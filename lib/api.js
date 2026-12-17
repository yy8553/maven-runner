/**
 * lib/api.js — 面板同源 HTTP API（薄壳，全部调用 runner）。
 * 路由：GET /state、GET /logs、GET /settings、GET /pick-dir、GET /scan-dir、POST /action（CSRF 同源校验）。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { readBody, sendJson } from './http.js'

const fspStat = fsp.stat
const fspReaddir = fsp.readdir
const fspAccess = fsp.access
const pathWinDirname = (p) => {
  const norm = String(p ?? '').replace(/[\\/]+$/, '')
  const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'))
  return idx > 0 ? norm.slice(0, idx) : norm
}
const pathWinJoin = (a, b) => `${String(a ?? '').replace(/[\\/]+$/, '')}\\${b}`

const ACTIONS = new Set(['scan', 'start', 'stop', 'restart', 'build', 'adopt-orphan', 'save-settings', 'forget-project', 'add-project'])

/**
 * CSRF 校验（本机开发面板版）：
 * API 仅绑定回环地址，信任边界是本机进程。规则：
 * 1. Host 非回环（理论上不会发生）：仅接受 Origin 与 Host 完全一致。
 * 2. Host 为回环时，拒绝携带 http(s) 跨站 Origin 的请求（浏览器 CSRF 防线）；
 *    放行其余形态：无 Origin（curl、同源 GET 式）、Origin: null（file:// 桌面壳）、
 *    自定义协议 Origin（桌面应用壳）、回环别名同端口（localhost/127.0.0.1/[::1] 互认）。
 * 实证背景：桌面端页面曾以 Origin 为 null/自定义协议访问，严格字符串/host 比对
 * 均会拒绝面板自身的合法 POST（"origin rejected"）。
 */
function loopbackName(host) {
  const h = String(host ?? '').toLowerCase()
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '[::ffff:127.0.0.1]'
}

function hostPort(host) {
  const h = String(host ?? '')
  const idx = h.lastIndexOf(':')
  return idx === -1 ? '' : h.slice(idx + 1)
}

function isSameOrigin(req) {
  const host = req.headers.host ?? ''
  if (!loopbackName(host)) {
    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin === '') return false
    try { return new URL(origin).host === host } catch { return false }
  }
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return true
  let parsed
  try { parsed = new URL(origin) } catch { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true // 桌面壳自定义协议
  if (!loopbackName(parsed.host)) return false // 跨站 http(s) 来源：拒绝
  return hostPort(parsed.host) === '' || hostPort(parsed.host) === hostPort(host)
}

export function createApiHandler({ runner, onIssue }) {
  return async function handleApi(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      if (req.method === 'POST') {
        if (!isSameOrigin(req)) {
          onIssue(`POST 被拒：Origin=${String(req.headers.origin)} Host=${String(req.headers.host)}`)
          sendJson(res, 403, { ok: false, error: 'origin rejected' })
          return
        }
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!ACTIONS.has(body.action)) {
          sendJson(res, 400, { ok: false, error: `unknown action ${String(body.action)}` })
          return
        }
        switch (body.action) {
          case 'scan':
            sendJson(res, 200, await runner.scan())
            return
          case 'start': {
            const mod = await runner.findModule(body.module)
            if (mod === null) {
              sendJson(res, 200, { ok: false, code: 'module-not-found', module: body.module })
              return
            }
            sendJson(res, 200, await runner.start(mod, {
              force: body.force === true,
              buildFirst: body.buildFirst === true,
              buildArgs: body.buildArgs,
            }))
            return
          }
          case 'stop': {
            const mod = await runner.findModule(body.module)
            if (mod === null) {
              sendJson(res, 200, { ok: false, code: 'module-not-found', module: body.module })
              return
            }
            sendJson(res, 200, await runner.stop(mod, { force: body.force === true }))
            return
          }
          case 'restart': {
            const mod = await runner.findModule(body.module)
            if (mod === null) {
              sendJson(res, 200, { ok: false, code: 'module-not-found', module: body.module })
              return
            }
            sendJson(res, 200, await runner.restart(mod, { force: body.force === true }))
            return
          }
          case 'build':
            sendJson(res, 200, await runner.build({ module: body.module, args: body.args }))
            return
          case 'adopt-orphan': {
            const mod = await runner.findModule(body.module)
            if (mod === null) {
              sendJson(res, 200, { ok: false, code: 'module-not-found', module: body.module })
              return
            }
            sendJson(res, 200, await runner.stop(mod))
            return
          }
          case 'save-settings': {
            const { settings, ...rest } = body
            if (settings === undefined || settings === null || typeof settings !== 'object') {
              sendJson(res, 200, { ok: false, code: 'invalid', reason: '缺少 settings 对象' })
              return
            }
            sendJson(res, 200, await runner.applySettings(settings))
            return
          }
          case 'forget-project': {
            if (typeof body.dir !== 'string' || body.dir.trim() === '') {
              sendJson(res, 200, { ok: false, code: 'invalid', reason: '缺少 dir' })
              return
            }
            runner.removeScannedProject(body.dir)
            sendJson(res, 200, { ok: true })
            return
          }
          case 'add-project': {
            // 扫描结果页「添加选中」：工程条目以扫描根为目录（body.scanRoot），并记录
            // 勾选的模块目录清单（body.moduleDirs）——工程列表/视图只展示勾选的模块。
            // 归组根可以是没有根 pom.xml 的聚合父目录（模块在子级，递归扫描发现）。
            const scanRoot = typeof body.scanRoot === 'string' && body.scanRoot.trim() !== '' ? body.scanRoot : body.dir
            if (typeof scanRoot !== 'string' || scanRoot.trim() === '') {
              sendJson(res, 200, { ok: false, code: 'invalid', reason: '缺少 dir/scanRoot' })
              return
            }
            try {
              const st = await fspStat(scanRoot)
              if (!st.isDirectory()) throw new Error('不是目录')
            } catch (error) {
              sendJson(res, 200, { ok: false, error: `目录不存在：${String(error?.message ?? error)}` })
              return
            }
            const moduleDirs = Array.isArray(body.moduleDirs)
              ? body.moduleDirs.filter((d) => typeof d === 'string' && d.trim() !== '')
              : undefined
            runner.addScannedProjectWithModules(scanRoot, moduleDirs)
            sendJson(res, 200, { ok: true, projectDir: scanRoot })
            return
          }
          default:
            sendJson(res, 400, { ok: false, error: 'unreachable' })
            return
        }
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (url.pathname.endsWith('/state')) {
        sendJson(res, 200, await runner.state())
        return
      }
      if (url.pathname.endsWith('/settings')) {
        sendJson(res, 200, { ok: true, settings: runner.getSettings() })
        return
      }
      if (url.pathname.endsWith('/failure-detail')) {
        // 失败详情：从该实例日志检索失败相关的关键行（前端点击「展开失败原因」时用）。
        // 两类失败形态都要覆盖：运行期异常（Caused by/SEVERE/StackOverflow）与
        // 编译期错误（[ERROR] 程序包/符号不存在——没有 Caused by 行，细节全在 [ERROR] 里）。
        const moduleName = url.searchParams.get('module') ?? 'root'
        try {
          const logs = await runner.logs(moduleName, undefined, 500)
          const lines = (logs?.lines ?? []).map((l) => l.text)
          const causes = lines
            .filter((t) => /Caused by:|SEVERE|严重:|NoSuchMethod|ClassNotFound|IllegalState|StackOverflow|\[ERROR\]/i.test(t))
            .filter((t) => !/^\[ERROR\]\s*$/.test(t.trim()) && !/To see the full stack trace|Re-run Maven|For more information/.test(t))
            .slice(-15)
          sendJson(res, 200, { ok: true, module: moduleName, causes })
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }
      if (url.pathname.endsWith('/artifact')) {
        // 构建产物：列出模块 target 下的 war/jar（名称/大小/时间戳）
        const moduleName = url.searchParams.get('module') ?? ''
        const mod = await runner.findModule(moduleName)
        if (mod === null) {
          sendJson(res, 200, { ok: false, error: 'module not found' })
          return
        }
        try {
          const targetDir = pathWinJoin(mod.dir, 'target')
          const entries = await fspReaddir(targetDir, { withFileTypes: true })
          const ext = mod.packaging === 'war' ? '.war' : '.jar'
          const artifacts = []
          for (const e of entries) {
            if (!e.isFile() || (!e.name.endsWith(ext) || e.name.endsWith('-sources.jar') || e.name.endsWith('-javadoc.jar'))) continue
            if (mod.packaging === 'jar' && !e.name.endsWith('.jar')) continue
            const st = await fspStat(pathWinJoin(targetDir, e.name))
            artifacts.push({ name: e.name, sizeMB: Math.round(st.size / 1048576 * 10) / 10, mtime: st.mtimeMs })
          }
          sendJson(res, 200, { ok: true, module: moduleName, dir: targetDir, artifacts })
        } catch (error) {
          sendJson(res, 200, { ok: true, module: moduleName, artifacts: [] })
        }
        return
      }
      if (url.pathname.endsWith('/pick-dir')) {
        // 列出目录下的子文件夹（供面板「选择文件夹」交互；Host 端有完整文件系统权限）
        const dir = url.searchParams.get('dir') ?? ''
        try {
          const stat = await fspStat(dir)
          if (!stat.isDirectory()) throw new Error('not a directory')
          const entries = await fspReaddir(dir, { withFileTypes: true })
          const dirs = entries
            .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'target')
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b))
          const hasPom = entries.some((e) => e.isFile() && e.name === 'pom.xml')
          sendJson(res, 200, { ok: true, dir, parent: pathWinDirname(dir), dirs, hasPom })
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }
      if (url.pathname.endsWith('/scan-dir')) {
        // 对任意目录执行一次扫描（不改配置的 workspaceRoot；结果即时返回不落配置）。
        // 允许扫任意目录（用户可能选父目录，工程在子级）——扫出 0 模块也是有效结果；
        // 仅目录不存在时报错。
        const dir = url.searchParams.get('dir') ?? ''
        try {
          const stat = await fspStat(dir)
          if (!stat.isDirectory()) {
            sendJson(res, 200, { ok: false, error: `路径不存在或不是目录：${dir}` })
            return
          }
        } catch {
          sendJson(res, 200, { ok: false, error: `路径不存在或不是目录：${dir}` })
          return
        }
        try {
          const result = await runner.scanDir(dir)
          // 已扫描清单中若记录了该工程的勾选模块（moduleDirs），结果只含勾选的模块
          // ——工程视图与首页列表展示同一份模块集。
          const entry = runner.getScannedProjects().find((p) =>
            String(p.dir ?? '').toLowerCase().replace(/[\\/]+$/, '') === String(result.workspaceRoot).toLowerCase().replace(/[\\/]+$/, ''))
          const selected = Array.isArray(entry?.moduleDirs) && entry.moduleDirs.length > 0
            ? entry.moduleDirs.map((d) => String(d).toLowerCase().replace(/[\\/]+$/, ''))
            : null
          const modules = selected === null
            ? result.modules
            : result.modules.filter((m) => selected.includes(String(m.dir).toLowerCase().replace(/[\\/]+$/, '')))
          sendJson(res, 200, { ok: true, ...result, modules })
        } catch (error) {
          sendJson(res, 200, { ok: false, error: `扫描异常：${String(error?.message ?? error)}` })
        }
        return
      }
      if (url.pathname.endsWith('/scanned-projects')) {
        // 已扫描工程列表（轻量摘要：模块清单来自各工程 scanner 的内存缓存/磁盘快照，
        // 运行状态取实例注册表——毫秒级返回，绝无全目录遍历）
        try {
          const summaries = await runner.scannedProjectSummaries()
          sendJson(res, 200, { ok: true, projects: summaries, defaultRoot: runner.getSettings().workspaceRoot })
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }
      if (url.pathname.endsWith('/logs')) {
        const moduleName = url.searchParams.get('module') ?? 'root'
        const since = Number(url.searchParams.get('since') ?? '0') || 0
        const lines = Number(url.searchParams.get('lines') ?? '0') || undefined
        sendJson(res, 200, await runner.logs(moduleName, since, lines))
        return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      try {
        onIssue(`API 处理异常：${String(error?.message ?? error)}`)
        sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      } catch { /* 连接已断 */ }
    }
  }
}
