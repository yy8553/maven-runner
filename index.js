/**
 * @local/maven-runner v1.0 — Host 半区装配。
 *
 * 组成：scanner（工程扫描）+ runner（运行时核心）+ tools（AI 工具）+ api（面板 HTTP API）。
 * Maven 子进程独立于 DSH 存活：dispose 不杀子进程，重启后靠孤儿接管回收（详见 docs/DETAIL.md）。
 */
import { createScanner } from './lib/scanner.js'
import { createRunner } from './lib/runner.js'
import { createToolDefinitions } from './lib/tools.js'
import { createApiHandler } from './lib/api.js'

const DEFAULTS = {
  workspaceRoot: 'F:\\岳阳\\综管',
  mvnPath: '',
  settingsFile: 'D:\\eclipse4.15\\env\\maven\\conf\\settings.xml',
  localRepository: 'D:\\repository2',
  extraArgs: '',
  buildArgs: 'clean install',
  buildBeforeStart: false,
  hotDeploy: true,
  jrebelAgentPath: '',
  logBufferLines: 2000,
  healthIntervalMs: 2000,
  startTimeoutMs: 600000,
  stopWaitMs: 15000,
  maxScanDepth: 4,
}

export const inject = ['tools', 'webServer', 'configEditor', 'workingDirectory']

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  const issues = []
  const recordIssue = (text) => {
    issues.push({ ts: Date.now(), text })
    if (issues.length > 100) issues.splice(0, issues.length - 100)
  }

  const scanner = createScanner({
    workspaceRoot: cfg.workspaceRoot,
    maxScanDepth: cfg.maxScanDepth,
    onIssue: (text) => recordIssue(`[scanner] ${text}`),
  })

  const runner = createRunner({
    config: cfg,
    scanner,
    configEditor: ctx.configEditor,
    onIssue: (text) => recordIssue(text),
  })

  // AI 工具（ctx.tools.register 内部即 ctx 级 effect，随 fiber 回收）。
  // workingDirectory 可选：工具执行时按调用者会话解析工作目录并自动切换扫描根，
  // 面板仍走配置的 workspaceRoot（两入口互不影响）。
  const workingDirResolver = ctx.workingDirectory !== undefined
    ? async (agent) => {
        if (agent === undefined || agent === null) return null
        try { return await ctx.workingDirectory.ensure(agent) } catch { return null }
      }
    : undefined
  for (const definition of createToolDefinitions(runner, { workingDirResolver })) {
    ctx.tools.register(definition)
  }

  // 面板 API 路由（生命周期交给框架；HMR 异常路径遗留的同名路由自愈）
  const handleApi = createApiHandler({
    runner,
    onIssue: (text) => recordIssue(`[api] ${text}`),
  })
  ctx.effect(() => {
    const route = {
      kind: 'prefix',
      path: '/api/maven-runner',
      handler: handleApi,
    }
    try {
      return ctx.webServer.register(route)
    } catch (error) {
      if (!String(error?.message ?? error).includes('duplicate')) throw error
      try {
        ctx.webServer.prefixes?.delete('/api/maven-runner')
      } catch {
        throw error
      }
      return ctx.webServer.register(route)
    }
  }, 'maven-runner.api-route')

  // 巡检定时器随 fiber 回收；不杀 Maven 子进程（独立于 DSH 存活）
  ctx.effect(() => () => {
    runner.dispose()
    issues.length = 0
  }, 'maven-runner.dispose')

  // 预热扫描（失败不阻塞激活，问题进入 issues 由日志暴露）
  scanner.rescan().catch((error) => {
    recordIssue(`[scanner] 预热扫描失败：${String(error?.message ?? error)}`)
  })
}
