/**
 * lib/runner.js — 运行时核心（工具与 HTTP API 的唯一实现层）。
 *
 * 职责：实例注册表（server/build 两类）、完整状态机、mvn 定位、进程树启停、
 * 分通道日志管道（内存环形 + 落盘备份）、健康探测退避、孤儿接管。
 * Maven 子进程独立于 DSH 存活：插件卸载/重载不杀子进程，靠孤儿接管回收。
 */
import { spawn } from 'node:child_process'
import { promises as fsp, statSync, readdirSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createScanner } from './scanner.js'

const IS_WIN = process.platform === 'win32'

/** Windows 控制台输出按 GB18030 解码；其他平台 UTF-8。 */
const OUTPUT_CODEC = IS_WIN ? 'gb18030' : 'utf-8'

const STATE = Object.freeze({
  IDLE: 'idle', STARTING: 'starting', RUNNING: 'running', STOPPING: 'stopping',
  STOPPED: 'stopped', EXITED: 'exited', FAILED: 'failed',
})

const TERMINAL = new Set([STATE.STOPPED, STATE.EXITED, STATE.FAILED])

/** starting 期健康探测退避表（ms），封顶 5s。 */
const HEALTH_BACKOFF_MS = [1000, 2000, 3000, 5000]

const DEFAULTS = {
  logBufferLines: 2000,
  healthIntervalMs: 2000,
  healthRequestTimeoutMs: 1500,
  startTimeoutMs: 600000,
  stopWaitMs: 15000,
  portProbeTimeoutMs: 800,
  portHolderCacheMs: 5000,
  buildArgs: 'clean install',
  buildBeforeStart: false,
  extraArgs: '',
  mvnPath: '',
  // Maven 定位默认值（与 IDEA 的工程配置对齐；留空 = 不附加对应参数）
  settingsFile: 'D:\\eclipse4.15\\env\\maven\\conf\\settings.xml',
  localRepository: 'D:\\repository2',
  // 热部署（JRebel）：启动 server 时附加 -javaagent 指向 JRebel agent + -Drebel.base。
  // agentPath 留空 = 自动探测常见位置；探测失败则不附加（普通模式，改代码需重启）。
  hotDeploy: true,
  jrebelAgentPath: '',
  issueLogSize: 50,
}

/** 构建参数白名单：禁止 shell 元字符（安全红线，不合法不入 shell）。分号同样禁止，避免歧义。 */
const BUILD_ARGS_RE = /^[A-Za-z0-9\s\-._=:,/\\]*$/

/** 构建参数净化（模块级纯函数，便于单测）。 */
export function sanitizeArgs(args, fallbackArgs) {
  const text = String(args ?? fallbackArgs ?? '').trim()
  if (text === '') return { ok: false, reason: '构建参数为空' }
  if (text.length > 500) return { ok: false, reason: '构建参数过长（>500 字符）' }
  if (!BUILD_ARGS_RE.test(text)) {
    return { ok: false, reason: `构建参数含不允许的字符（仅允许字母数字空格 - _ . = : , / \\）：${text}` }
  }
  return { ok: true, text }
}

/** 附加参数净化（server 启动用）：允许为空；非空时同构建参数白名单（防注入，面板现可直接改此值）。 */
function sanitizeExtraArgs(text) {
  const t = String(text ?? '').trim()
  if (t === '') return { ok: true, text: '' }
  if (t.length > 500) return { ok: false, reason: '附加参数过长（>500 字符）' }
  if (!BUILD_ARGS_RE.test(t)) {
    return { ok: false, reason: `附加参数含不允许的字符（仅允许字母数字空格 - _ . = : , / \\）：${t}` }
  }
  return { ok: true, text: t }
}

/**
 * 拼装 Maven 定位参数（-s settingsFile / -Dmaven.repo.local）。
 * 优先级：用户参数里已显式携带时不重复注入（-s / -Dmaven.repo.local 任一前缀匹配即认作已指定）。
 */
export function composeMavenLocationArgs(extraArgs, settingsFile, localRepository) {
  const parts = []
  const user = String(extraArgs ?? '').trim()
  const hasUser = (needle) => user.toLowerCase().includes(needle.toLowerCase())
  if (settingsFile !== undefined && settingsFile !== null && String(settingsFile).trim() !== '' && !hasUser('-s ')) {
    parts.push(`-s "${String(settingsFile).trim()}"`)
  }
  if (localRepository !== undefined && localRepository !== null && String(localRepository).trim() !== '' && !hasUser('-dmaven.repo.local')) {
    parts.push(`-Dmaven.repo.local="${String(localRepository).trim()}"`)
  }
  if (user !== '') parts.push(user)
  return parts.join(' ')
}

/**
 * 设置页补丁校验（纯函数，供单测与面板保存前置校验）。
 * 只接受已知字段；文本字段走白名单（路径禁引号与 Windows 非法字符，参数禁 shell 元字符）；
 * 数值字段钳位到安全区间；布尔字段归一化。返回 { ok, value } 或 { ok:false, reason }。
 */
export function validateSettingsInput(patch) {
  const out = {}
  const errors = []
  const text = (key, { required = false, allowEmpty = false, pattern } = {}) => {
    if (patch[key] === undefined || patch[key] === null) return
    const raw = String(patch[key] ?? '').trim()
    if (raw === '') {
      if (required && !allowEmpty) errors.push(`${key} 不能为空`)
      else out[key] = ''
      return
    }
    if (raw.length > 500) { errors.push(`${key} 过长（>500 字符）`); return }
    if (pattern !== undefined && !pattern.test(raw)) { errors.push(`${key} 含不允许的字符`); return }
    out[key] = raw
  }
  const pathPattern = /^[^"\r\n*?<>|]*$/
  const argsPattern = /^[A-Za-z0-9\s\-._=:,/\\]*$/
  text('workspaceRoot', { required: true, pattern: pathPattern })
  text('mvnPath', { allowEmpty: true, pattern: pathPattern })
  text('settingsFile', { allowEmpty: true, pattern: pathPattern })
  text('localRepository', { allowEmpty: true, pattern: pathPattern })
  text('jrebelAgentPath', { allowEmpty: true, pattern: pathPattern })
  text('extraArgs', { allowEmpty: true, pattern: argsPattern })
  text('buildArgs', { required: true, pattern: argsPattern })
  if (patch.buildBeforeStart !== undefined && patch.buildBeforeStart !== null) {
    out.buildBeforeStart = patch.buildBeforeStart === true || patch.buildBeforeStart === 'true'
  }
  if (patch.hotDeploy !== undefined && patch.hotDeploy !== null) {
    out.hotDeploy = patch.hotDeploy === true || patch.hotDeploy === 'true'
  }
  const num = (key, min, max) => {
    if (patch[key] === undefined || patch[key] === null || patch[key] === '') return
    const n = Math.round(Number(patch[key]))
    if (!Number.isFinite(n) || n < min || n > max) { errors.push(`${key} 需为 ${min}~${max} 的整数`); return }
    out[key] = n
  }
  num('logBufferLines', 100, 100000)
  num('healthIntervalMs', 500, 60000)
  num('startTimeoutMs', 10000, 3600000)
  num('stopWaitMs', 2000, 120000)
  num('maxScanDepth', 1, 10)
  if (errors.length > 0) return { ok: false, reason: errors.join('；') }
  if (Object.keys(out).length === 0) return { ok: false, reason: '没有可保存的变更' }
  return { ok: true, value: out }
}
/** 行解码器（导出供单测）：每个流独立实例（修 D2：禁止跨流共享 pending 缓冲）。 */
export function createLineDecoder(codec, onLine) {
  const decoder = new TextDecoder(codec)
  let pending = []
  return (chunk) => {
    let start = 0
    for (;;) {
      const nl = chunk.indexOf(0x0a, start)
      if (nl === -1) break
      let piece
      if (pending.length === 0 && start === 0) {
        piece = chunk.subarray(0, nl)
      } else {
        pending.push(chunk.subarray(start, nl))
        piece = Buffer.concat(pending)
        pending = []
      }
      const line = decoder.decode(piece, { stream: false }).replace(/\r$/, '')
      if (line !== '') onLine(line)
      start = nl + 1
    }
    if (start < chunk.length) pending.push(chunk.subarray(start))
  }
}

function isNonTerminal(status) {
  return status !== undefined && status !== null && !TERMINAL.has(status)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function moduleKey(dir) {
  return path.resolve(dir).toLowerCase()
}

// ---------------------------------------------------------------------------
// 网络/进程探测工具
// ---------------------------------------------------------------------------

function isPortOpen(port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let settled = false
    const done = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function runCommand(file, args) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, output: String(error) })
      return
    }
    const chunks = []
    child.stdout?.on('data', (c) => chunks.push(c))
    child.stderr?.on('data', (c) => chunks.push(c))
    child.on('error', (error) => resolve({ code: -1, output: String(error) }))
    child.on('close', (code) => {
      resolve({ code: code ?? 0, output: new TextDecoder(OUTPUT_CODEC).decode(Buffer.concat(chunks)) })
    })
  })
}

/** 查找端口占用进程（netstat → PID → tasklist 进程名）。 */
// netstat 输出共享缓存（3s）：同一次 state 轮询里多个模块探测共用一次 netstat 子进程，
// 避免每模块各跑一次（100-300ms/次 × N）。缓存 Promise 本身防并发重复 spawn。
let netstatCache = { at: 0, promise: null }

function netstatOutput() {
  if (netstatCache.promise !== null && Date.now() - netstatCache.at < 3000) return netstatCache.promise
  netstatCache = { at: Date.now(), promise: runCommand('netstat', ['-ano', '-p', 'TCP']) }
  return netstatCache.promise
}

async function findPortHolder(port, cache, cacheMs) {
  if (port === undefined || port === null) return null
  const cached = cache.get(port)
  // 占用结果缓存 cacheMs（默认 5s）；「空闲」结果只缓存 1.5s——空闲是瞬时状态，
  // 下一秒就可能被占（如用户刚启动服务），过久缓存会让面板漏报占用。
  const effectiveMs = cached !== undefined && cached.holder === null ? Math.min(cacheMs, 1500) : cacheMs
  if (cached !== undefined && Date.now() - cached.at < effectiveMs) return cached.holder
  let holder = null
  if (await isPortOpen(port, DEFAULTS.portProbeTimeoutMs)) {
    if (!IS_WIN) {
      holder = { pid: null, name: 'unknown', cmdline: null }
    } else {
      const netstat = await netstatOutput()
      let pid = null
      for (const rawLine of netstat.output.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line.includes('LISTENING')) continue
        const m = /:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line)
        if (m !== null && Number(m[1]) === port) pid = Number(m[2])
      }
      if (pid === null) {
        holder = { pid: null, name: 'unknown', cmdline: null }
      } else {
        const tasklist = await runCommand('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
        const first = (tasklist.output.split(/\r?\n/).find((l) => l.trim() !== '') ?? '').trim()
        const nameM = /^"([^"]+)"/.exec(first)
        holder = { pid, name: nameM === null ? 'unknown' : nameM[1], cmdline: null }
      }
    }
  }
  cache.set(port, { at: Date.now(), holder })
  return holder
}

// 命令行读取缓存（10s）：同一 pid 的命令行在轮询期内不变，缓存消除 wmic/powershell
// 子进程的重复 spawn（每次 200-400ms，是面板轮询变慢的主要来源）。
const cmdlineCache = new Map() // pid -> { at, value }

async function readProcessCommandLine(pid) {
  if (!IS_WIN || pid === null) return null
  const cached = cmdlineCache.get(pid)
  if (cached !== undefined && Date.now() - cached.at < 10000) return cached.value
  const wmic = await runCommand('wmic', ['process', 'where', `processid=${pid}`, 'get', 'commandline', '/format:list'])
  const m = /^CommandLine=(.+)$/m.exec(wmic.output)
  let value = null
  if (m !== null) value = m[1].trim()
  else {
    const ps = await runCommand('powershell', [
      '-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ])
    const line = ps.output.trim()
    value = line === '' ? null : line
  }
  cmdlineCache.set(pid, { at: Date.now(), value })
  if (cmdlineCache.size > 200) { // 防增长：清最旧的 50 条
    const keys = [...cmdlineCache.keys()].slice(0, 50)
    for (const k of keys) cmdlineCache.delete(k)
  }
  return value
}

async function killPid(pid) {
  try {
    if (IS_WIN) {
      const result = await runCommand('taskkill', ['/PID', String(pid), '/T', '/F'])
      return result.code === 0
    }
    process.kill(pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

function probeHealth(urlString) {
  return new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    try {
      const req = http.get(urlString, { timeout: DEFAULTS.healthRequestTimeoutMs }, (res) => {
        res.resume()
        done({ reachable: true, status: res.statusCode ?? null })
      })
      req.on('timeout', () => { req.destroy(); done({ reachable: false, status: null }) })
      req.on('error', () => done({ reachable: false, status: null }))
    } catch {
      done({ reachable: false, status: null })
    }
  })
}

// ---------------------------------------------------------------------------
// mvn 定位（修 D11：不再裸依赖 PATH）
// ---------------------------------------------------------------------------

async function resolveMvnPath(config, onIssue) {
  const exeName = IS_WIN ? 'mvn.cmd' : 'mvn'
  const candidates = []
  if (config.mvnPath) candidates.push(config.mvnPath)
  for (const envName of ['MAVEN_HOME', 'MVN_HOME', 'M2_HOME']) {
    const base = process.env[envName]
    if (base) candidates.push(path.join(base, 'bin', exeName))
  }
  if (IS_WIN) {
    const where = await runCommand('where.exe', ['mvn.cmd'])
    for (const line of where.output.split(/\r?\n/)) {
      const p = line.trim()
      if (p.toLowerCase().endsWith('mvn.cmd')) candidates.push(p)
    }
  } else {
    const which = await runCommand('which', ['mvn'])
    const p = which.output.trim().split(/\r?\n/)[0]
    if (p) candidates.push(p)
  }
  for (const p of candidates) {
    try {
      await fsp.access(p)
      return p
    } catch {
      onIssue(`mvn 候选路径不可用：${p}`)
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Runner 主体
// ---------------------------------------------------------------------------

/** 轻量 pom 字段提取（build 目录目标用；与 scanner 的窄解析同款正则）。 */
function textBetweenCompat(text, tag) {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(text)
  return m === null ? undefined : m[1].trim()
}

function stripBlockCompat(text, tag) {
  return text.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '')
}

export function createRunner({ config, scanner, onIssue = () => {}, configEditor }) {
  const cfg = { ...DEFAULTS, ...config }
  const instances = new Map() // key(dir 小写) -> 实例
  const portCache = new Map() // port -> {at, holder}
  const issues = []           // 插件级问题日志（环形）
  let mvnPathCache = undefined // undefined=未解析, null=解析失败
  let ticker = null

  const issue = (text) => {
    issues.push({ ts: Date.now(), text })
    if (issues.length > cfg.issueLogSize) issues.shift()
    onIssue(text)
  }

  // ---- 设置页（面板可视化改配置） --------------------------------------------

  const SETTING_KEYS = new Set([
    'workspaceRoot', 'mvnPath', 'settingsFile', 'localRepository', 'extraArgs', 'buildArgs', 'buildBeforeStart',
    'logBufferLines', 'healthIntervalMs', 'startTimeoutMs', 'stopWaitMs', 'maxScanDepth',
    'hotDeploy', 'jrebelAgentPath',
  ])
  function getSettings() {
    const view = {}
    for (const key of SETTING_KEYS) view[key] = cfg[key] ?? (DEFAULTS[key] ?? null)
    view.mvnResolved = mvnPathCache ?? null
    view.workspaceRoot = scanner.snapshot.root ?? cfg.workspaceRoot
    return view
  }

  /**
   * 应用设置补丁：先校验（白名单/钳位），运行时热更（scanner 换根重扫、mvn 缓存失效），
   * 再经 configEditor 持久化到 profile 补丁层（普通字段会触发插件重启，重启后 apply 以新配置重建）。
   * editor 缺席时仍热更本次会话，但明确回报「未持久化」。
   */
  async function applySettings(patch) {
    const checked = validateSettingsInput(patch)
    if (!checked.ok) return { ok: false, code: 'invalid', reason: checked.reason }
    const next = checked.value
    // 运行时热更（对已是 DEFAULTS 键的 cfg 覆写）
    if (next.workspaceRoot !== undefined && next.workspaceRoot !== cfg.workspaceRoot) {
      const res = scanner.rescanAt(next.workspaceRoot)
      if (res !== undefined && typeof res.then === 'function') await res.catch(() => {})
    }
    if (next.mvnPath !== undefined) mvnPathCache = undefined // 强制重新解析
    for (const [key, value] of Object.entries(next)) cfg[key] = value
    issue(`设置已更新：${Object.keys(next).join(', ')}${configEditor === undefined ? '（仅本次会话，未能持久化）' : ''}`)
    // 持久化（写 profile 补丁层；普通字段触发插件重启，下次 apply 以新配置重建）
    if (configEditor !== undefined) {
      try {
        const entry = configEditor.entries().find((e) => e.name === '@local/maven-runner' && e.patchId === 'maven-runner')
        if (entry === undefined) return { ok: true, applied: next, persisted: false, reason: 'profile 中找不到本插件行（injected 行不可直接编辑）' }
        await configEditor.edit(entry, (current) => ({ ...current, ...next }))
        return { ok: true, applied: next, persisted: true }
      } catch (error) {
        return { ok: true, applied: next, persisted: false, reason: String(error?.message ?? error) }
      }
    }
    return { ok: true, applied: next, persisted: false, reason: '当前环境无 configEditor 服务' }
  }

  // ---- 已扫描项目（持久化：workspaceRoot 的 target/maven-runner-logs/projects.json） ----

  const normRoot = (p) => String(p ?? '').toLowerCase().replace(/[\\/]+$/, '')
  let scannedProjects = [] // [{ dir, lastUsedAt, moduleDirs? }]：moduleDirs 显式记录勾选的模块目录（缺省=全量）
  const projectsFile = () => path.join(cfg.workspaceRoot, 'target', 'maven-runner-logs', 'projects.json')

  async function loadScannedProjects() {
    try {
      const text = await fsp.readFile(projectsFile(), 'utf8')
      const data = JSON.parse(text)
      if (Array.isArray(data)) {
        // 兼容旧格式（纯字符串数组）
        scannedProjects = data
          .map((d) => (typeof d === 'string' ? { dir: d, lastUsedAt: 0 } : d))
          .filter((d) => typeof d?.dir === 'string' && d.dir.trim() !== '')
        scannedProjects.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
      }
    } catch { /* 首次运行：空 */ }
  }

  function saveScannedProjects() {
    fsp.mkdir(path.dirname(projectsFile()), { recursive: true })
      .then(() => fsp.writeFile(projectsFile(), JSON.stringify(scannedProjects, null, 2), 'utf8'))
      .catch((error) => issue(`已扫描项目清单写盘失败（忽略）：${String(error?.message ?? error)}`))
  }

  function addScannedProject(root) {
    const norm = normRoot(root)
    if (norm === '') return
    if (!scannedProjects.some((d) => normRoot(d.dir) === norm)) {
      scannedProjects = [{ dir: String(root), lastUsedAt: Date.now() }, ...scannedProjects]
      saveScannedProjects()
    }
  }

  /** 添加/更新一个工程条目并记录其勾选的模块目录清单（勾选添加流程使用）。
   * moduleDirs 为空/缺省 = 全量（该根下扫描出的所有模块）。 */
  function addScannedProjectWithModules(root, moduleDirs) {
    const norm = normRoot(root)
    if (norm === '') return
    const now = Date.now()
    const dirs = Array.isArray(moduleDirs) && moduleDirs.length > 0
      ? moduleDirs.map((d) => String(d)).filter((d) => d.trim() !== '')
      : undefined // undefined = 全量
    const existing = scannedProjects.find((d) => normRoot(d.dir) === norm)
    if (existing !== undefined) {
      existing.lastUsedAt = now
      existing.moduleDirs = dirs
    } else {
      scannedProjects = [{ dir: String(root), lastUsedAt: now, moduleDirs: dirs }, ...scannedProjects]
    }
    scannedProjects.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
    saveScannedProjects()
  }

  /** Windows 风格路径拼接（兼容正斜杠输入；fs API 对混合分隔符容忍）。 */
  function pathWinJoinCompat(a, b) {
    return path.join(String(a ?? '').replace(/[\\/]+$/, ''), b)
  }

  /** 触碰工程（start/stop/restart/build 后调用）：更新 lastUsedAt 并置顶排序。 */
  function touchProjectByModuleDir(dir) {
    const norm = normRoot(dir)
    const item = scannedProjects.find((d) => normRoot(d.dir) === norm)
    if (item === undefined) return
    item.lastUsedAt = Date.now()
    scannedProjects.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
    saveScannedProjects()
  }

  // 长驻工程 scanner 池：每个已扫描目录一个实例（带磁盘快照恢复 + 后台新鲜度校准单飞），
  // 避免侧栏首页/工程视图每次轮询都新建 scanner 全量重扫（大工程 4-5s × N 的卡顿根源）。
  const projectScanners = new Map() // normRoot -> scanner
  function projectScanner(dir) {
    const norm = normRoot(dir)
    let s = projectScanners.get(norm)
    if (s === undefined) {
      s = createScanner({ workspaceRoot: String(dir), maxScanDepth: cfg.maxScanDepth, onIssue: issue })
      projectScanners.set(norm, s)
    }
    return s
  }

  // 按工程记忆的 Maven 环境（normRoot -> {localRepository, settingsFile, source}）：
  // scanDir 时从工程 .idea/workspace.xml 自动读取（与 IDEA 对齐），start/build 时优先使用。
  const projectMavenEnv = new Map()

  /** 读工程 .idea/workspace.xml 里的 localRepository / userSettingsFile（IDEA 每工程各自覆盖）。
   * 无 .idea 或无 MavenGeneralSettings 记录时返回 null（回落全局默认）。 */
  async function readIdeaMavenEnv(root) {
    try {
      const wsFile = path.join(root, '.idea', 'workspace.xml')
      const text = await fsp.readFile(wsFile, 'utf8')
      const lr = /<option\s+name="localRepository"\s+value="([^"]+)"/.exec(text)
      const us = /<option\s+name="userSettingsFile"\s+value="([^"]+)"/.exec(text)
      if (lr === null && us === null) return null
      // IDEA 的 value 里可能带 XML 转义的反斜杠无需处理；仅解码 &amp; 等常见实体
      const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      return {
        localRepository: lr !== null ? decode(lr[1]) : cfg.localRepository,
        settingsFile: us !== null ? decode(us[1]) : cfg.settingsFile,
        source: 'idea-workspace',
      }
    } catch {
      return null
    }
  }

  /** 从模块目录向上逐级找最近的 .idea/workspace.xml 并读取 Maven 配置
   * （父子工程嵌套场景：epoint-web-zwfw/.idea 记 d:\repository1，父目录无 .idea）。
   * 最多向上 6 级；全部无 .idea 返回 null（回落全局默认）。 */
  async function readIdeaMavenEnvUpward(moduleDir) {
    let cur = path.dirname(String(moduleDir ?? ''))
    for (let depth = 0; depth < 6; depth++) {
      const env = await readIdeaMavenEnv(cur)
      if (env !== null) return env
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    return null
  }

  /** 组装某**模块目录**生效的 Maven 定位参数：优先用已预热的项目记忆（projectMavenEnv），
   * 未命中时沿目录向上找祖先条目（扫描根的记忆适用于其下模块），再不行回落全局配置。 */
  function mavenArgsFor(moduleDir, userArgs) {
    const norm = normRoot(moduleDir)
    const env = projectMavenEnv.get(norm)
    if (env !== undefined) return composeMavenLocationArgs(userArgs, env.settingsFile, env.localRepository)
    // 向上找祖先记忆：模块目录在某个已记忆扫描根之下 → 该扫描根的配置适用
    let cur = path.dirname(norm)
    for (let depth = 0; depth < 6; depth++) {
      const ancestor = projectMavenEnv.get(cur)
      if (ancestor !== undefined) return composeMavenLocationArgs(userArgs, ancestor.settingsFile, ancestor.localRepository)
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    return composeMavenLocationArgs(userArgs, cfg.settingsFile, cfg.localRepository)
  }

  void loadScannedProjects()

  // ---- 日志管道 ------------------------------------------------------------

  const ERROR_RE = /\[ERROR\]|BUILD FAILURE|Caused by:/

  async function appendLogFileSync(inst, entry) {
    const fileName = inst.kind === 'build' ? `${inst.name}.build.log` : `${inst.name}.log`
    const file = path.join(inst.dir, 'target', 'maven-runner-logs', fileName)
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true })
      const stamp = new Date(entry.ts).toISOString()
      await fsp.appendFile(file, `${stamp} [${entry.channel}] ${entry.text}\n`, 'utf8')
    } catch (error) {
      if (!inst.fileSinkBroken) {
        inst.fileSinkBroken = true
        issue(`日志落盘失败（${file}）：${String(error?.message ?? error)}，仅保留内存日志`)
      }
    }
  }

  function pushLog(inst, text, channel = 'out') {
    inst.logSeq += 1
    const entry = { seq: inst.logSeq, ts: Date.now(), channel, text }
    inst.log.push(entry)
    if (inst.log.length > cfg.logBufferLines) inst.log.shift()
    if (ERROR_RE.test(text) && inst.failureReason === undefined) inst.failureReason = text
    void appendLogFileSync(inst, entry)
  }

  function tailFromDisk(inst, lines) {
    const fileName = inst === null ? '' : (inst.kind === 'build' ? `${inst.name}.build.log` : `${inst.name}.log`)
    if (fileName === '') return Promise.resolve([])
    const file = path.join(inst.dir, 'target', 'maven-runner-logs', fileName)
    return fsp.readFile(file, 'utf8')
      .then((text) => {
        const all = text.split('\n').filter((l) => l.trim() !== '')
        return all.slice(-lines).map((l) => ({ seq: 0, ts: 0, channel: 'file', text: l }))
      })
      .catch(() => [])
  }

  // ---- 实例与状态机 ----------------------------------------------------------

  function setStatus(inst, status, note) {
    inst.status = status
    if (note !== undefined) pushLog(inst, `[maven-runner] ${note}`)
  }

  function ensureInstance(name, dir, pomPath, kind, extra = {}) {
    const key = moduleKey(dir)
    let inst = instances.get(key)
    if (inst === undefined || inst.kind !== kind) {
      inst = {
        key, name, dir, pomPath, kind,
        status: STATE.IDLE, pid: null, cmdline: null, child: null,
        startedAt: 0, finishedAt: null, exitCode: null,
        log: [], logSeq: 0, failureReason: undefined, fileSinkBroken: false,
        url: null, httpStatus: null, timeouts: 0, nextCheckAt: 0, healthStage: 0,
        buildArgs: null, buildWaiters: [],
        ...extra,
      }
      instances.set(key, inst)
    }
    return inst
  }

  function finalize(inst, code) {
    inst.exitCode = code
    inst.finishedAt = Date.now()
    if (inst.kind === 'build') {
      // 构建：0 → exited（成功）；非 0 → failed
      setStatus(inst, code === 0 ? STATE.EXITED : STATE.FAILED,
        code === 0
          ? `构建完成（exit 0，耗时 ${Math.round((inst.finishedAt - inst.startedAt) / 1000)}s）`
          : `构建失败（exit ${code}）`)
    } else if (inst.status === STATE.STARTING) {
      setStatus(inst, code === 0 ? STATE.EXITED : STATE.FAILED, `进程退出（exit ${code}）`)
    } else if (inst.status === STATE.RUNNING) {
      setStatus(inst, code === 0 ? STATE.EXITED : STATE.FAILED, `进程退出（exit ${code}）`)
    }
    // stopping 状态的终态化由 stopInstance 在端口确认后完成
    const waiters = inst.buildWaiters.splice(0)
    for (const w of waiters) {
      // 联动回调异步执行，异常必须落问题日志，避免未处理 rejection
      void Promise.resolve().then(w).catch((error) => issue(`构建联动回调异常：${String(error?.message ?? error)}`))
    }
    inst.child = null
  }

  // ---- mvn 进程启动（M0 spike 验证的配方） ----------------------------------

  /** 生成 JRebel rebel.xml（模块级，classpath 指向该模块 target/classes）。
   * 格式与 JRebel IDEA 插件生成的一致（rebel-2_1.xsd）。 */
  function buildRebelXml(moduleDir) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!--
  由 maven-runner 插件自动生成，供 JRebel 热部署使用（classpath 监听 target/classes）。
-->
<application generated-by="maven-runner" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="http://www.zeroturnaround.com" xsi:schemaLocation="http://www.zeroturnaround.com http://update.zeroturnaround.com/jrebel/rebel-2_1.xsd">
	<classpath>
		<dir name="${moduleDir.replace(/\\/g, '/')}/target/classes"></dir>
	</classpath>
</application>
`
  }

  async function getMvnPath() {
    if (mvnPathCache !== undefined) return mvnPathCache
    mvnPathCache = await resolveMvnPath(cfg, issue)
    if (mvnPathCache === null) issue('未找到 mvn 可执行文件：请配置 mvnPath 或检查 PATH/M2_HOME')
    return mvnPathCache
  }

  /** JRebel agent 探测：返回启动命令需要的 -javaagent/-Drebel.base 参数数组。
   * 探测顺序：配置的 jrebelAgentPath → IDEA 插件目录的 jrebel64.dll → JREBEL_HOME。
   * 均不可用（或开关关闭）时返回 []，启动走普通模式。 */
  async function jrebelAgentArgs(moduleDir) {
    if (cfg.hotDeploy !== true) return []
    const candidates = []
    if (cfg.jrebelAgentPath) candidates.push(cfg.jrebelAgentPath)
    // IDEA 插件可能装在 Roaming（插件本体）或 Local（缓存）任一 JetBrains 目录下
    const ideaBases = [path.join(process.env.APPDATA ?? '', 'JetBrains'), path.join(process.env.LOCALAPPDATA ?? '', 'JetBrains')]
    try {
      for (const ideaBase of ideaBases) {
        if (!fsSyncExists(ideaBase)) continue
        for (const ver of fsSyncReaddir(ideaBase)) {
          if (!/^IntelliJIdea/.test(ver)) continue
          candidates.push(path.join(ideaBase, ver, 'plugins', 'jr-ide-intellij', 'jrebel6', 'lib', 'jrebel64.dll'))
        }
      }
    } catch { /* 目录不可读：跳过 */ }
    if (process.env.JREBEL_HOME) candidates.push(path.join(process.env.JREBEL_HOME, 'lib', 'jrebel64.dll'))
    for (const dll of candidates) {
      try {
        await fsp.access(dll)
        // -Drebel.base 指向用户级 JRebel 数据目录（与 IDEA 一致，license 复用）
        const rebelBase = path.join(process.env.USERPROFILE ?? '', '.jrebel')
        // JRebel agent 是原生 .dll/.so：JVM 参数用 -agentpath（-javaagent 只支持 jar），
        // 与 IDEA 启动参数（-agentpath:...jrebel64.dll）一致。
        // JRebel agent 是原生 .dll/.so：JVM 参数用 -agentpath（-javaagent 只支持 jar），
        // 与 IDEA 启动参数（-agentpath:...jrebel64.dll）一致。
        // MAVEN_OPTS 环境变量里的引号解析规则与命令行不同，路径无空格时不加引号最稳。
        return [`-agentpath:${dll}`, `-Drebel.base=${rebelBase}`]
      } catch { /* 下一个候选 */ }
    }
    issue('热部署已开启但未找到 JRebel agent（jrebel64.dll）——本次启动为普通模式。可安装 JRebel 或在设置页配置 jrebelAgentPath。')
    return []
  }

  function fsSyncExists(p) {
    try { return statSync(p).isDirectory() } catch { return false }
  }
  function fsSyncReaddir(p) {
    try { return readdirSync(p) } catch { return [] }
  }

  /** 白名单式挑选环境变量：Windows 环境块对 PATH/PATH 大小写重复敏感，
   * spread 全量 process.env 后再经 cmd.exe 会产生损坏的环境块（进程静默死亡）。
   * Maven 运行只需要少量变量，白名单传递最稳。 */
  function pickEnv(env, keys) {
    const out = {}
    for (const key of Object.keys(env)) {
      if (keys.some((k) => k.toLowerCase() === key.toLowerCase())) out[key] = env[key]
    }
    return out
  }

  const MVN_ENV_KEYS = ['PATH', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'TEMP', 'TMP',
    'JAVA_HOME', 'MAVEN_HOME', 'MVN_HOME', 'M2_HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'MAVEN_OPTS', 'JREBEL_HOME', 'REBEL_BASE']

  function spawnMvn(mvnPath, pomPath, argsText, cwd, extraEnv) {
    const inner = `"${mvnPath}" -f "${pomPath}"${argsText === '' ? '' : ` ${argsText}`}`
    // spike 结论：cmd /d /s /c 必须再包一层外引号（/s 剥掉首尾各一）
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${inner}"`], {
      windowsVerbatimArguments: true,
      windowsHide: true,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: extraEnv !== undefined
        ? { ...pickEnv(process.env, MVN_ENV_KEYS), ...extraEnv }
        : undefined,
    })
    return child
  }

  function attachStreams(inst, child) {
    const onOut = createLineDecoder(OUTPUT_CODEC, (line) => pushLog(inst, line, 'out'))
    const onErr = createLineDecoder(OUTPUT_CODEC, (line) => pushLog(inst, line, 'err'))
    child.stdout?.on('data', onOut)
    child.stderr?.on('data', onErr)
    child.on('error', (error) => {
      pushLog(inst, `[maven-runner] 进程错误：${String(error?.message ?? error)}`, 'err')
      if (inst.status === STATE.STARTING) setStatus(inst, STATE.FAILED)
    })
    child.on('exit', (code) => finalize(inst, code))
  }

  // ---- 构建任务（kind: build） ----------------------------------------------

  /** 后台执行构建；可选 onDone(exitCode) 回调（供 buildBeforeStart 联动）。 */
  async function runBuild(target, args, onDone) {
    const sanitized = sanitizeArgs(args, cfg.buildArgs)
    if (!sanitized.ok) return { ok: false, code: 'bad-args', reason: sanitized.reason }

    const key = moduleKey(target.dir)
    const existing = instances.get(key)
    if (existing !== undefined && isNonTerminal(existing.status)) {
      return { ok: false, code: existing.kind === 'build' ? 'build-in-progress' : 'server-busy',
        status: existing.status }
    }
    try {
      await fsp.access(target.pomPath)
    } catch {
      return { ok: false, code: 'pom-not-found', pomPath: target.pomPath }
    }
    const mvnPath = await getMvnPath()
    if (mvnPath === null) return { ok: false, code: 'mvn-not-found' }

    const inst = ensureInstance(target.name, target.dir, target.pomPath, 'build', { buildArgs: sanitized.text })
    inst.status = STATE.STARTING
    inst.startedAt = Date.now()
    inst.finishedAt = null
    inst.exitCode = null
    inst.failureReason = undefined
    inst.fileSinkBroken = false
    inst.log = []      // 清空上一轮日志：新构建从头展示，不与旧日志混淆
    inst.logSeq = 0
    inst.buildWaiters = onDone !== undefined ? [onDone] : []

    // 构建同样带上 Maven 定位参数（mavenArgsFor 沿目录向上命中工程记忆，用户参数已带则不重复）
    const fullArgs = mavenArgsFor(inst.dir, sanitized.text)
    let child
    try {
      child = spawnMvn(mvnPath, inst.pomPath, fullArgs, inst.dir)
    } catch (error) {
      setStatus(inst, STATE.FAILED, `启动失败：${String(error)}`)
      return { ok: false, code: 'spawn-failed', error: String(error) }
    }
    inst.child = child
    inst.pid = child.pid ?? null
    inst.cmdline = `mvn -f "${inst.pomPath}" ${fullArgs}`
    attachStreams(inst, child)
    pushLog(inst, `[maven-runner] 构建：${inst.cmdline}（cwd=${inst.dir}）`)
    touchProjectByModuleDir(inst.dir)
    return { ok: true, code: 'build-started', module: inst.name, buildId: inst.key, pid: inst.pid, args: fullArgs }
  }

  /** 根工程伪模块（聚合构建用）；固定名 root，便于 status/logs 寻址。 */
  async function rootBuildTarget() {
    const root = scanner.snapshot.root
    if (!root) return null
    const pomPath = path.join(root, 'pom.xml')
    try { await fsp.access(pomPath) } catch { return null }
    return { name: 'root', dir: root, pomPath }
  }

  // ---- 启动 server（kind: server） ------------------------------------------

  async function startServer(mod, options = {}) {
    const force = options.force === true
    const key = moduleKey(mod.dir)
    const existing = instances.get(key)
    if (existing !== undefined && isNonTerminal(existing.status)) {
      return {
        ok: false,
        code: existing.kind === 'build' ? 'build-in-progress' : existing.status === STATE.STOPPING ? 'busy-stopping' : 'already-running',
        module: mod.artifactId,
        status: existing.status,
        url: existing.url ?? null,
        pid: existing.pid,
      }
    }

    const mvnPath = await getMvnPath()
    if (mvnPath === null) {
      return { ok: false, code: 'mvn-not-found', module: mod.artifactId,
        hint: '未找到 mvn：请检查 PATH/M2_HOME，或在插件配置 mvnPath' }
    }

    // 端口预检（启动决策必须实时，绕过读轮询缓存）
    portCache.clear()
    const holder = await findPortHolder(mod.port, portCache, 0)
    if (holder !== null) {
      if (!force) {
        const cmdline = holder.pid !== null ? await readProcessCommandLine(holder.pid) : null
        const looksLikeSelf = cmdline !== null && cmdline.toLowerCase().includes(mod.pomPath.toLowerCase())
        return {
          ok: false,
          code: 'port-busy',
          module: mod.artifactId,
          port: mod.port,
          pid: holder.pid,
          processName: holder.name,
          likelyOrphan: looksLikeSelf,
          advice: looksLikeSelf
            ? '占用者命令行与本模块 pom 匹配，疑似上次运行残留；可调用 maven_stop 直接回收后重试。'
            : '端口被其他进程占用；征得用户同意后可带 force: true 强杀该进程再启动。',
        }
      }
      if (holder.pid !== null) {
        const killed = await killPid(holder.pid)
        portCache.clear()
        const after = await findPortHolder(mod.port, portCache, 0)
        if (!killed || after !== null) {
          return {
            ok: false, code: 'kill-failed', module: mod.artifactId, port: mod.port,
            pid: holder.pid, processName: holder.name, killed, stillBusy: after !== null,
            hint: '强杀后端口仍被占用，已放弃启动；请人工确认占用进程后再试。',
          }
        }
      }
      await sleep(800)
    }

    const inst = ensureInstance(mod.artifactId, mod.dir, mod.pomPath, 'server')
    inst.status = STATE.STARTING
    inst.startedAt = Date.now()
    inst.finishedAt = null
    inst.exitCode = null
    inst.failureReason = undefined
    inst.fileSinkBroken = false
    inst.log = []      // 清空上一轮日志：新启动从头展示
    inst.logSeq = 0
    inst.url = null
    inst.httpStatus = null
    inst.timeouts = 0
    inst.healthStage = 0
    inst.nextCheckAt = Date.now() + HEALTH_BACKOFF_MS[0]
    // 确定性预热：模块目录无 Maven 环境记忆时现场读一次 .idea（沿目录向上找），
    // 保证 mavenArgsFor 无论扫描路径如何都能拿到该模块的 IDEA 配置。
    if (projectMavenEnv.get(normRoot(inst.dir)) === undefined) {
      const env = await readIdeaMavenEnvUpward(inst.dir)
      if (env !== null) projectMavenEnv.set(normRoot(inst.dir), env)
    }

    // 启动命令：Maven 定位参数（按工程记忆的 settings/仓库，用户参数已带则不重复）
    // + 全局 extraArgs + goal。热部署（JRebel）是 JVM 参数，经 MAVEN_OPTS 环境变量
    // 注入（mvn 命令行不认识 -javaagent，直接拼会 Unrecognized option）。
    const jrebelArgs = cfg.hotDeploy === true ? await jrebelAgentArgs(inst.dir) : []
    // tomcat7:run 场景附加 JVM 系统属性：跳过 WEB-INF/lib 全量注解扫描。
    // Tomcat7 内嵌容器对 JDK9+ 构建的 jar（含 module-info.class）逐个抛
    // ClassFormatException 且扫描极慢/卡死（益阳 yyzwfw 实测 10 分钟无进展）；
    // Epoint 工程 web.xml 完整声明了 listener/filter/servlet，无需注解扫描。
    const tomcatScanSkip = String(mod.goal ?? '').includes('tomcat7:run')
      ? ['-Dtomcat.util.scan.StandardJarScanFilter.jarsToSkip=*.jar']
      : []
    const jvmArgs = [...jrebelArgs, ...tomcatScanSkip]
    const argsText = [
      mavenArgsFor(inst.dir, cfg.extraArgs),
      mod.goal,
    ].filter((s) => s !== '').join(' ')
    let child
    try {
      child = spawnMvn(mvnPath, inst.pomPath, argsText, inst.dir,
        jvmArgs.length > 0 ? { MAVEN_OPTS: [process.env.MAVEN_OPTS, ...jvmArgs].filter((s) => s !== '').join(' ') } : undefined)
    } catch (error) {
      setStatus(inst, STATE.FAILED, `启动失败：${String(error)}`)
      return { ok: false, code: 'spawn-failed', module: mod.artifactId, error: String(error) }
    }
    inst.child = child
    inst.pid = child.pid ?? null
    inst.cmdline = `mvn -f "${inst.pomPath}" ${argsText}`
    attachStreams(inst, child)
    pushLog(inst, `[maven-runner] 启动：${inst.cmdline}（cwd=${inst.dir}）`)
    pushLog(inst, `[maven-runner] 健康检查地址：${mod.healthUrl}`)
    touchProjectByModuleDir(inst.dir)
    return { ok: true, module: mod.artifactId, pid: inst.pid, status: inst.status, healthUrl: mod.healthUrl }
  }

  /** buildBeforeStart 联动：先构建，成功后自动启动（全程后台，调用方立即返回）。 */
  async function startWithBuild(mod, options = {}) {
    const queued = await runBuild(
      { name: mod.artifactId, dir: mod.dir, pomPath: mod.pomPath },
      options.buildArgs ?? cfg.buildArgs,
      async (exitCode) => {
        if (exitCode !== 0) return // 构建失败：构建实例已 failed，不再启动
        const mod2 = options.modProvider !== undefined ? await options.modProvider() : mod
        if (mod2 !== null) await startServer(mod2, { force: options.force === true, skipBuildCheck: true })
      },
    )
    if (!queued.ok) return queued
    return { ok: true, code: 'build-queued', module: mod.artifactId,
      buildId: queued.buildId, hint: '已排队：先执行构建，构建成功后自动启动；用 maven_status 跟踪进度。' }
  }

  // ---- 停止 ------------------------------------------------------------------

  async function stopServer(inst) {
    if (inst.status === STATE.STOPPING) return { ok: false, code: 'busy-stopping', module: inst.name }
    if (inst.status !== STATE.STARTING && inst.status !== STATE.RUNNING && inst.status !== STATE.FAILED) {
      return { ok: false, code: 'not-running', module: inst.name, status: inst.status }
    }
    setStatus(inst, STATE.STOPPING, '正在停止…')
    const mod = scanner.snapshot.modules.find((m) => moduleKey(m.dir) === inst.key)
    const port = mod?.port
    if (IS_WIN) {
      if (inst.pid !== null) await runCommand('taskkill', ['/PID', String(inst.pid), '/T', '/F'])
    } else {
      try { process.kill(-inst.pid, 'SIGTERM') } catch {
        try { inst.child?.kill('SIGKILL') } catch { /* 已退出 */ }
      }
    }
    // 确认式停止：等进程退出 && 端口释放（修 D5/D7）
    const deadline = Date.now() + cfg.stopWaitMs
    while (Date.now() < deadline) {
      const exited = inst.status === STATE.STOPPING ? inst.child === null : true
      const portFree = port === undefined || port === null || !(await isPortOpen(port, 500))
      if (exited && portFree) {
        setStatus(inst, STATE.STOPPED, `已停止（端口 ${port ?? '-'} 已释放）`)
        return { ok: true, module: inst.name, status: STATE.STOPPED, portReleased: true }
      }
      await sleep(500)
    }
    setStatus(inst, STATE.FAILED, `停止超时：${cfg.stopWaitMs}ms 内端口未释放`)
    const holder = port !== undefined && port !== null ? await findPortHolder(port, portCache, 0) : null
    return {
      ok: false, code: 'port-still-busy', module: inst.name, port,
      pid: holder?.pid ?? null, processName: holder?.name ?? null,
      hint: '进程已退出但端口未释放（可能被其他进程接管），请人工确认。',
    }
  }

  async function stopBuild(inst) {
    if (!isNonTerminal(inst.status)) return { ok: false, code: 'not-running', module: inst.name, status: inst.status }
    if (IS_WIN) {
      if (inst.pid !== null) await runCommand('taskkill', ['/PID', String(inst.pid), '/T', '/F'])
    } else {
      try { process.kill(-inst.pid, 'SIGTERM') } catch { try { inst.child?.kill('SIGKILL') } catch { /* 已退出 */ } }
    }
    const deadline = Date.now() + cfg.stopWaitMs
    while (Date.now() < deadline && isNonTerminal(inst.status)) await sleep(300)
    if (isNonTerminal(inst.status)) return { ok: false, code: 'stop-timeout', module: inst.name }
    return { ok: true, module: inst.name, status: inst.status, portReleased: true }
  }

  /** 停止入口：实例优先；无实例时探测端口占用者——孤儿（命令行含本模块 pom）直接回收，外部进程必须显式 force。 */
  async function stopModule(mod, options = {}) {
    const key = moduleKey(mod.dir)
    const inst = instances.get(key)
    if (inst !== undefined && isNonTerminal(inst.status)) {
      return inst.kind === 'build' ? stopBuild(inst) : stopServer(inst)
    }
    // 无活跃实例：端口可能被孤儿（上次残留）或外部进程占用
    portCache.clear()
    const holder = await findPortHolder(mod.port, portCache, 0)
    if (holder === null || holder.pid === null) {
      return { ok: false, code: 'not-running', module: mod.artifactId }
    }
    const cmdline = await readProcessCommandLine(holder.pid)
    const matches = cmdline !== null && cmdline.toLowerCase().includes(mod.pomPath.toLowerCase())
    if (!matches && options.force !== true) {
      return {
        ok: false,
        code: 'external-occupant',
        module: mod.artifactId,
        port: mod.port,
        pid: holder.pid,
        processName: holder.name,
        hint: '占用进程与本模块无关（疑似其他工程的实例）。确认后可带 force: true 强杀，或自行处理。',
      }
    }
    const killed = await killPid(holder.pid)
    portCache.clear()
    return {
      ok: killed,
      module: mod.artifactId,
      killedExternal: killed ? { pid: holder.pid, name: holder.name, orphan: matches } : null,
      hint: killed ? undefined : 'taskkill 失败，请人工处理。',
    }
  }

  // ---- 健康探测（全局 ticker + 退避） ----------------------------------------

  async function tick() {
    const now = Date.now()
    for (const inst of instances.values()) {
      if (inst.kind !== 'server') continue
      if (inst.status === STATE.STARTING && now - inst.startedAt > cfg.startTimeoutMs) {
        setStatus(inst, STATE.FAILED,
          `启动超时（${Math.round(cfg.startTimeoutMs / 1000)}s 内未就绪），请查看日志判断原因`)
        continue
      }
      if (inst.status !== STATE.STARTING && inst.status !== STATE.RUNNING) continue
      if (now < inst.nextCheckAt) continue
      const mod = scanner.snapshot.modules.find((m) => moduleKey(m.dir) === inst.key)
      if (mod === undefined) continue
      const result = await probeHealth(mod.healthUrl)
      if (result.reachable) {
        inst.httpStatus = result.status
        inst.timeouts = 0
        inst.nextCheckAt = now + cfg.healthIntervalMs
        if (inst.status !== STATE.RUNNING) {
          inst.url = mod.healthUrl
          setStatus(inst, STATE.RUNNING, `健康检查通过（HTTP ${result.status}）→ ${inst.url}`)
        }
        continue
      }
      inst.timeouts += 1
      if (inst.status === STATE.STARTING) {
        inst.healthStage = Math.min(inst.healthStage + 1, HEALTH_BACKOFF_MS.length - 1)
        inst.nextCheckAt = now + HEALTH_BACKOFF_MS[inst.healthStage]
      } else if (inst.timeouts >= 3) {
        setStatus(inst, STATE.FAILED, '健康检查连续失败，标记为异常（进程可能仍在运行，请查看日志）')
      } else {
        inst.nextCheckAt = now + cfg.healthIntervalMs
      }
    }
  }

  // ---- 视图 ------------------------------------------------------------------

  function instanceView(inst) {
    if (inst === undefined || inst === null) return null
    return {
      kind: inst.kind,
      status: inst.status,
      pid: inst.pid,
      startedAt: inst.startedAt === 0 ? null : inst.startedAt,
      finishedAt: inst.finishedAt,
      exitCode: inst.exitCode,
      url: inst.url,
      httpStatus: inst.httpStatus,
      logSeq: inst.logSeq,
      logLines: inst.log.length,
      failureReason: inst.failureReason ?? null,
      buildArgs: inst.buildArgs,
    }
  }

  async function orphanOf(mod) {
    if (mod.port === undefined || mod.port === null) return null
    const inst = instances.get(moduleKey(mod.dir))
    if (inst !== undefined && (inst.status === STATE.STARTING || inst.status === STATE.RUNNING)) return null
    const holder = await findPortHolder(mod.port, portCache, cfg.portHolderCacheMs)
    if (holder === null || holder.pid === null) return null
    if (inst !== undefined && holder.pid === inst.pid) return null
    if (holder.cmdline === null) holder.cmdline = await readProcessCommandLine(holder.pid)
    const matches = holder.cmdline !== null
      && holder.cmdline.toLowerCase().includes(mod.pomPath.toLowerCase())
    if (!matches) return null
    return { pid: holder.pid, name: holder.name, cmdline: holder.cmdline }
  }

  async function stateView() {
    const snap = await scanner.ensureFresh()
    // 所有模块的端口探测并行执行（netstat/tasklist/wmic 子进程每次 100-300ms，
    // 串行 = N×300ms 拖慢面板；并行 = 一次探测时长）
    const modules = await Promise.all(snap.modules.map(async (mod) => {
      const inst = instances.get(moduleKey(mod.dir))
      const orphan = await orphanOf(mod)
      let portHolder = null
      if (orphan === null && (inst === undefined || !isNonTerminal(inst.status))) {
        const holder = await findPortHolder(mod.port, portCache, cfg.portHolderCacheMs)
        if (holder !== null) portHolder = holder
      }
      return {
        artifactId: mod.artifactId,
        dir: mod.dir,
        pomPath: mod.pomPath,
        packaging: mod.packaging,
        type: mod.type,
        goal: mod.goal,
        scope: mod.scope ?? 'build',
        port: mod.port,
        contextPath: mod.contextPath,
        healthUrl: mod.healthUrl,
        instance: instanceView(inst),
        orphan,
        portHolder,
      }
    }))
    // 构建任务视图（含根工程/api 等非 server 目标）
    const builds = []
    for (const inst of instances.values()) {
      if (inst.kind !== 'build') continue
      builds.push({
        name: inst.name,
        dir: inst.dir,
        status: inst.status,
        pid: inst.pid,
        buildArgs: inst.buildArgs,
        startedAt: inst.startedAt === 0 ? null : inst.startedAt,
        finishedAt: inst.finishedAt,
        exitCode: inst.exitCode,
        logSeq: inst.logSeq,
        logLines: inst.log.length,
        failureReason: inst.failureReason ?? null,
      })
    }
    return {
      workspaceRoot: snap.root,
      scannedAt: snap.at,
      modules,
      builds,
      hints: snap.hints,
      issues: issues.slice(-20),
      mvnPath: mvnPathCache ?? null,
    }
  }

  /** 按名字或目录解析模块：目录形式时，若不在主 scanner 清单（面板扫的任意目录工程），
   * 用独立长驻 scanner 按 dir 解析——启动/停止/重启对任意目录工程同样可用。 */
  async function findModule(name) {
    const raw = String(name ?? '')
    if (raw === '') return null
    const isDir = raw.includes('\\') || raw.includes('/')
    const snap = await scanner.ensureFresh()
    const lower = raw.toLowerCase()
    const inMain = snap.modules.find((m) => m.artifactId.toLowerCase() === lower)
      ?? snap.modules.find((m) => moduleKey(m.dir) === moduleKey(raw))
      ?? snap.modules.find((m) => m.artifactId.toLowerCase().includes(lower))
    if (inMain !== undefined) return inMain
    if (isDir) {
      const external = await projectScanner(raw).ensureFresh()
      const mod = external.modules.find((m) => moduleKey(m.dir) === moduleKey(raw))
        ?? external.modules.find((m) => m.artifactId.toLowerCase() === lower)
        ?? null
      if (mod !== null) {
        // 面板任意目录工程：补 mavenEnv 记忆（与 scanDir 一致）
        const env = await readIdeaMavenEnv(external.root)
        if (env !== null) projectMavenEnv.set(normRoot(external.root), env)
        return mod
      }
    }
    return null
  }

  async function logsOf(name, since, lines) {
    const wantTail = lines !== undefined && lines > 0
    let inst = null
    let moduleName = name
    if (name === undefined || name === null || name === '' || String(name).toLowerCase() === 'root') {
      const root = await rootBuildTarget()
      if (root !== null) inst = instances.get(moduleKey(root.dir)) ?? null
      moduleName = inst?.name ?? 'root'
    } else {
      // 目录形式（面板任意目录工程）：先查实例注册表（key=dir），再解析模块元数据
      const raw = String(name)
      const isDir = raw.includes('\\') || raw.includes('/')
      if (isDir) {
        inst = instances.get(moduleKey(raw)) ?? null
        let metaDir = raw
        let metaName = path.basename(raw.replace(/[\\/]+$/, ''))
        if (inst === null) {
          // 无活跃实例：外部 scanner 解析元数据（artifactId + 目录），回落磁盘日志
          try {
            const external = await projectScanner(raw).ensureFresh()
            const mod = external.modules.find((m) => moduleKey(m.dir) === moduleKey(raw))
            if (mod !== undefined) { metaDir = mod.dir; metaName = mod.artifactId }
          } catch { /* 目录无效：按原样回落 */ }
        } else {
          metaName = inst.name
        }
        if (inst === null) {
          const tail = await tailFromDisk({ dir: metaDir, kind: 'server', name: metaName }, wantTail ? lines : 0)
          return { ok: true, module: metaName, status: null, lines: tail, next: 0, fromFile: tail.length > 0 }
        }
        moduleName = metaName
      } else {
        const snap = await scanner.ensureFresh()
        const lower = raw.toLowerCase()
        // 先按可运行模块找（server 日志），再按全量清单找（build 日志）
        const mod = snap.modules.find((m) => m.artifactId.toLowerCase() === lower)
          ?? snap.modules.find((m) => moduleKey(m.dir) === moduleKey(String(name)))
          ?? snap.modules.find((m) => m.artifactId.toLowerCase().includes(lower))
        const all = mod ?? snap.allModules.find((m) => m.artifactId.toLowerCase() === lower)
          ?? snap.allModules.find((m) => moduleKey(m.dir) === moduleKey(String(name)))
          ?? snap.allModules.find((m) => m.artifactId.toLowerCase().includes(lower))
        if (all === undefined) return { ok: false, code: 'module-not-found', module: name }
        inst = instances.get(moduleKey(all.dir)) ?? null
        moduleName = all.artifactId
      }
    }
    if (inst === null) {
      const dir = await dirOfName(moduleName)
      const kind = moduleKey(dir) === moduleKey(scanner.snapshot.root ?? dir) ? 'build' : 'server'
      const tail = await tailFromDisk({ dir, kind, name: moduleName }, wantTail ? lines : 0)
      return { ok: true, module: moduleName, status: null, lines: tail, next: 0, fromFile: tail.length > 0 }
    }
    const firstSeq = inst.logSeq - inst.log.length
    const fromSeq = Math.max(since ?? 0, firstSeq)
    let slice = inst.log.slice(fromSeq - firstSeq)
    if (wantTail) slice = slice.slice(-lines)
    return {
      ok: true,
      module: moduleName,
      kind: inst.kind,
      status: inst.status,
      lines: slice.map((e) => ({ seq: e.seq, ts: e.ts, channel: e.channel, text: e.text })),
      next: inst.logSeq,
    }
  }

  async function dirOfName(name) {
    const snap = await scanner.ensureFresh()
    const lower = String(name).toLowerCase()
    const hit = snap.allModules.find((m) => m.artifactId.toLowerCase() === lower)
      ?? snap.allModules.find((m) => moduleKey(m.dir) === moduleKey(String(name)))
    return hit?.dir ?? scanner.snapshot.root ?? process.cwd()
  }

  /** 重启：停止（含等端口）→ 重新启动。 */
  async function restartModule(mod, options = {}) {
    const stopResult = await stopModule(mod)
    if (stopResult.ok === false && stopResult.code !== 'not-running') {
      return { ok: false, code: 'stop-failed', stop: stopResult }
    }
    const mod2 = await findModule(mod.artifactId)
    if (mod2 === null) return { ok: false, code: 'module-not-found', module: mod.artifactId }
    const deadline = Date.now() + cfg.stopWaitMs
    while (Date.now() < deadline && (await isPortOpen(mod2.port, 500))) await sleep(500)
    const startResult = await startServer(mod2, { force: options.force === true })
    return { ok: startResult.ok, stop: stopResult, start: startResult }
  }

  function startTicker() {
    if (ticker === null) {
      ticker = setInterval(() => { void tick().catch((e) => issue(`健康巡检异常：${String(e?.message ?? e)}`)) }, 500)
      if (typeof ticker.unref === 'function') ticker.unref()
    }
  }

  function dispose() {
    if (ticker !== null) { clearInterval(ticker); ticker = null }
    // 不杀子进程（K5）：Maven 任务独立于 DSH 存活
  }

  startTicker()

  return {
    // server
    start: async (mod, options) => (options?.buildFirst === true
      ? startWithBuild(mod, options)
      : startServer(mod, options)),
    stop: stopModule,
    restart: restartModule,
    // settings
    getSettings,
    applySettings,
    // build
    build: async ({ module, args }) => {
      // 目标解析基于全量 pom 清单（含 api/impl 等不可运行模块，多模块 install 链的关键）
      if (module === undefined || module === null || module === '' || String(module).toLowerCase() === 'root') {
        const target = await rootBuildTarget()
        if (target === null) return { ok: false, code: 'root-pom-not-found', hint: `聚合根 ${scanner.snapshot.root}\\pom.xml 不存在` }
        return runBuild(target, args, undefined)
      }
      // 传入的是目录（面板任意目录工程的模块卡片带 dir）：目录下有 pom.xml 即可作为构建目标，
      // 不要求在主 scanner 清单里（清单只覆盖配置的 workspaceRoot，面板可扫任意目录的工程）
      if (String(module).includes('\\') || String(module).includes('/')) {
        const pomPath = pathWinJoinCompat(module, 'pom.xml')
        try {
          await fsp.access(pomPath)
          const pomText = await fsp.readFile(pomPath, 'utf8')
          const noParent = stripBlockCompat(pomText, 'parent')
          const artifactId = textBetweenCompat(noParent, 'artifactId') ?? path.basename(String(module))
          return runBuild({ name: artifactId, dir: String(module), pomPath }, args, undefined)
        } catch {
          return { ok: false, code: 'pom-not-found', pomPath }
        }
      }
      const snap = await scanner.ensureFresh()
      const lower = String(module).toLowerCase()
      const all = snap.allModules.find((m) => m.artifactId.toLowerCase() === lower)
        ?? snap.allModules.find((m) => moduleKey(m.dir) === moduleKey(String(module)))
        ?? snap.allModules.find((m) => m.artifactId.toLowerCase().includes(lower))
      if (all === undefined) {
        return { ok: false, code: 'module-not-found', module, hint: '可先调用 maven_scan 查看工程模块清单' }
      }
      return runBuild({ name: all.artifactId, dir: all.dir, pomPath: all.pomPath }, args, undefined)
    },
    // views
    state: stateView,
    findModule,
    status: async (name) => {
      const state = await stateView()
      if (name === undefined || name === null || name === '') return { ok: true, ...state }
      const lower = String(name).toLowerCase()
      const found = state.modules.find((m) => m.artifactId.toLowerCase() === lower)
        ?? state.modules.find((m) => m.artifactId.toLowerCase().includes(lower))
      if (found !== undefined) return { ok: true, module: found }
      // 构建目标（如 root 或非运行模块）：回退到 builds 视图
      const build = state.builds.find((b) => b.name.toLowerCase() === lower)
      if (build !== undefined) return { ok: true, module: build }
      return { ok: false, code: 'module-not-found', module: name }
    },
    logs: logsOf,
    scan: async () => {
      const snap = await scanner.rescan()
      return { ok: true, workspaceRoot: snap.root, scannedAt: snap.at, modules: snap.modules, hints: snap.hints }
    },
    /** 换根重扫（设置页修改 workspaceRoot 后调用；scanner 原生 rescan 仍用旧根，此方法换根） */
    rescanRoot: (root) => scanner.rescanAt(root),
    /** 对任意目录做一次独立扫描（面板「选择文件夹」/工程视图轮询用）：不改动当前 workspaceRoot 配置。
     * 每个目录持有一个**长驻 scanner**（带磁盘快照 + 后台校准）：首次调用秒回磁盘快照，
     * 后续轮询命中内存缓存毫秒级；目录遍历只在后台单飞进行，永不阻塞接口。
     * 同时读取该工程 .idea/workspace.xml 的 Maven 配置（localRepository/userSettingsFile），
     * 与 IDEA 对齐后按工程记忆——启动/构建该工程时自动使用。 */
    scanDir: async (dir) => {
      const target = String(dir ?? '').trim()
      if (target === '') return { ok: false, error: '目录为空' }
      const scanner2 = projectScanner(target)
      const snap = await scanner2.ensureFresh()
      // 注意：不自动加入已扫描清单——「勾选 → 添加」才入清单（扫描页是纯发现页）
      const mavenEnv = await readIdeaMavenEnv(snap.root)
      if (mavenEnv !== null) projectMavenEnv.set(normRoot(snap.root), mavenEnv)
      // 预热每个模块子目录的 .idea 记忆（父子工程各自覆盖仓库/settings，如西宁
      // epoint-web-zwfw/.idea 记 d:\repository1）——供 start/build 的 mavenArgsFor 按
      // 模块目录就近命中。
      for (const mod of snap.modules) {
        const env = await readIdeaMavenEnv(mod.dir)
        if (env !== null) projectMavenEnv.set(normRoot(mod.dir), env)
      }
      // 热部署准备：为缺 rebel.xml 的模块自动生成（JRebel 依赖它感知 target/classes 热替换）
      const rebelGenerated = []
      if (cfg.hotDeploy === true) {
        for (const mod of snap.modules) {
          const rebelFile = path.join(mod.dir, 'target', 'classes', 'rebel.xml')
          try {
            await fsp.access(rebelFile)
          } catch {
            try {
              await fsp.mkdir(path.dirname(rebelFile), { recursive: true })
              await fsp.writeFile(rebelFile, buildRebelXml(mod.dir), 'utf8')
              rebelGenerated.push(mod.artifactId)
            } catch (error) {
              issue(`rebel.xml 生成失败（${mod.artifactId}）：${String(error?.message ?? error)}`)
            }
          }
        }
        if (rebelGenerated.length > 0) issue(`已为 ${rebelGenerated.length} 个模块生成 rebel.xml（热部署）`)
      }
      // 端口探测与主 stateView 同款（并行 + netstat 共享缓存）：portHolder/orphan 供
      // 树形视图展示占用与一键杀死。并行执行避免多模块串行累积延迟。
      const modules = await Promise.all(snap.modules.map(async (mod) => {
        const inst = instances.get(moduleKey(mod.dir))
        const orphan = await orphanOf(mod)
        let portHolder = null
        if (orphan === null && (inst === undefined || !isNonTerminal(inst.status))) {
          const holder = await findPortHolder(mod.port, portCache, cfg.portHolderCacheMs)
          if (holder !== null) portHolder = holder
        }
        return { ...mod, instance: instanceView(inst), orphan, portHolder, rebelGenerated: rebelGenerated.includes(mod.artifactId) }
      }))
      return {
        workspaceRoot: snap.root,
        scannedAt: snap.at,
        restored: snap.restored === true,
        mavenEnv,
        modules,
        allModules: snap.allModules,
        hints: snap.hints,
      }
    },
    /** 查询某工程记忆的 Maven 环境（面板显示用；未记录时返回全局默认）。 */
    projectMavenEnv: (dir) => projectMavenEnv.get(normRoot(dir)) ?? {
      localRepository: cfg.localRepository, settingsFile: cfg.settingsFile, source: 'global',
    },
    /** 已扫描工程的轻量状态摘要（侧栏首页用）：模块清单来自各工程长驻 scanner 的缓存/快照
     * （毫秒级），运行状态直接取 runner 实例注册表——绝不在该路径做全目录遍历。
     * 清理判据只看**目录本身是否存在**（工程根下可以没有 pom.xml——聚合父目录的合法形态，
     * 模块在子级由递归扫描发现）；目录被删/移动才清除。 */
    scannedProjectSummaries: async () => {
      const out = []
      const dropped = []
      for (const item of [...scannedProjects]) {
        const dir = typeof item === 'string' ? item : item.dir
        const lastUsedAt = typeof item === 'object' ? (item.lastUsedAt ?? 0) : 0
        // 该工程勾选的模块目录清单（缺省/空 = 全量展示）
        const selectedDirs = Array.isArray(item.moduleDirs) && item.moduleDirs.length > 0
          ? new Set(item.moduleDirs.map((d) => normRoot(d)))
          : null
        try {
          const st = await fsp.stat(dir)
          if (!st.isDirectory()) throw new Error('not a directory')
        } catch {
          dropped.push(dir) // 目录已删除/移动：自动清理
          continue
        }
        const snap = await projectScanner(dir).ensureFresh()
        // 模块行状态含孤儿/端口占用探测（scanDir 同款，并行 + 缓存）：
        // 孤儿（上次启动的残留）在 DSH 重启后不在 instances 里，只读 instances 会漏报——
        // 树形与摘要必须同源，否则摘要显示启动中/树里显示未运行的矛盾会重现。
        const allMods = await Promise.all(snap.modules.map(async (mod) => {
          const inst = instances.get(moduleKey(mod.dir))
          const orphan = await orphanOf(mod)
          let portHolder = null
          let status = inst?.status ?? 'idle'
          if (orphan !== null) {
            status = 'starting' // 残留进程视为「启动中/占用」状态展示，摘要与树形一致
          } else if (inst === undefined || !isNonTerminal(inst.status)) {
            const holder = await findPortHolder(mod.port, portCache, cfg.portHolderCacheMs)
            if (holder !== null) portHolder = holder
          }
          return { artifactId: mod.artifactId, port: mod.port, status, url: inst?.url ?? null, dir: mod.dir, orphan, portHolder }
        }))
        // 只展示清单内勾选的模块（勾选时记录了 moduleDirs）；全量工程展示全部
        const mods = selectedDirs === null
          ? allMods
          : allMods.filter((m) => selectedDirs.has(normRoot(m.dir)))
        out.push({
          dir: snap.root,
          scannedAt: snap.at,
          lastUsedAt,
          restored: snap.restored === true,
          modules: mods,
          runningCount: mods.filter((m) => m.status === 'running' || m.status === 'starting').length,
        })
      }
      if (dropped.length > 0) {
        scannedProjects = scannedProjects.filter((d) => !dropped.some((x) => normRoot(x) === normRoot(typeof d === 'string' ? d : d.dir)))
        saveScannedProjects()
        issue(`已扫描清单清理了 ${dropped.length} 个失效目录：${dropped.join(', ')}`)
      }
      return out
    },
    // 已扫描项目（持久化：workspaceRoot 同级的 projects.json，DSH 重启后保留；按最近使用排序）
    getScannedProjects: () => [...scannedProjects],
    addScannedProject: (root) => addScannedProject(root),
    /** 勾选添加：记录工程 + 勾选的模块目录清单（工程视图/首页只展示这些模块） */
    addScannedProjectWithModules: (root, moduleDirs) => addScannedProjectWithModules(root, moduleDirs),
    touchProject: (dir) => touchProjectByModuleDir(dir),
    removeScannedProject: (root) => {
      const norm = normRoot(root)
      scannedProjects = scannedProjects.filter((d) => normRoot(d.dir) !== norm)
      saveScannedProjects()
    },
    // meta
    dispose,
    issues: () => issues.slice(),
  }
}
