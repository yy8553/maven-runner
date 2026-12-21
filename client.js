/**
 * Client half of the maven-runner bundle (v1.1).
 * 以会话头部 View 标签页（conversation.view 槽位，与「会话数据诊断」同机制）呈现「Maven 运行」面板：
 * 模块卡片（状态灯/启停/重启/构建/日志）+ 根工程构建 + 孤儿接管条 + 实时日志（过滤/滚动/分色）。
 * 数据来自 Host 半区的同源 HTTP API；文案集中 STRINGS（Client locale 服务未在本会话验证，暂不接 ctx.locale）。
 */
window.__ModuleLoader__.load({
  id: '@local/maven-runner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const API = '/api/maven-runner'
    const STATE_REFRESH_MS = 2000
    const LOG_REFRESH_MS = 1000
    const BACKOFF_MS = 10000
    const MAX_LOG_ROWS = 1500

    const STRINGS = {
      title: 'Maven 运行',
      buildProject: '构建工程',
      start: '启动', stop: '停止', restart: '重启', logs: '日志',
      starting: '启动中…',
      forceStart: '强杀并启动', adopt: '接管并停止',
      buildBtn: '构建', buildPlaceholder: 'clean install',
      buildBeforeStart: '启动前先构建',
      noModules: '未发现可运行模块（可对根工程执行构建）',
      logEmpty: '暂无日志（启动或构建后可查看）',
      logLoading: '日志加载中…',
      connLost: '连接已断开，重试中…',
      stopping: '停止中…',
      autoScroll: '自动滚动', filter: '过滤…',
      adoptHint: '发现疑似上次运行的进程',
      rescan: '重新扫描',
      tabRun: '运行',
      tabSettings: '设置',
      settingsTitle: '运行器设置',
      settingsSave: '保存设置',
      settingsSaving: '保存中…',
      settingsSaved: '已保存（配置持久化，插件将自动重载生效）',
      settingsSessionOnly: '已生效本次会话，但未能持久化',
      settingsReset: '放弃修改',
      fWorkspaceRoot: '工程根目录',
      fWorkspaceRootHint: 'Maven 工作区根目录（递归扫描其中的 pom.xml）',
      fMvnPath: 'mvn 可执行文件（留空自动探测）',
      fMvnPathHint: '如 D:\\eclipse4.15\\env\\maven\\bin\\mvn.cmd',
      fSettingsFile: 'Maven settings.xml 路径',
      fSettingsFileHint: '默认 D:\\eclipse4.15\\env\\maven\\conf\\settings.xml；留空则用 mvn 默认定位',
      fLocalRepository: '本地仓库路径',
      fLocalRepositoryHint: '默认 D:\\repository2（与 IDEA 一致）；留空则用 settings.xml 中的配置',
      fHotDeploy: '热部署（JRebel）',
      fHotDeployHint: '启动时自动附加 JRebel agent（探测 IDEA 插件目录）；改 Java 代码无需重启',
      fJrebelAgentPath: 'JRebel agent 路径（留空自动探测）',
      fJrebelAgentPathHint: '如 C:\\Users\\…\\jrebel6\\lib\\jrebel64.dll',
      fExtraArgs: '全局附加参数（server 启动用，全局一份）',
      fExtraArgsHint: '已默认注入 -s 与 -Dmaven.repo.local（见上两项）；此处填额外参数，重复时以这里为准',
      fBuildArgs: '默认构建参数',
      fBuildBeforeStart: '启动前先构建（全局默认）',
      fLogBufferLines: '日志内存缓冲行数',
      fHealthIntervalMs: '健康检查间隔（毫秒）',
      fStartTimeoutMs: '启动就绪超时（毫秒）',
      fStopWaitMs: '停止等待端口释放（毫秒）',
      fMaxScanDepth: '扫描目录深度',
      fMvnResolved: '当前解析到的 mvn',
    }

    const STATUS_META = {
      idle: { label: '未运行', tone: 'idle' },
      starting: { label: '启动中', tone: 'warn' },
      running: { label: '运行中', tone: 'ok' },
      stopping: { label: '停止中', tone: 'warn' },
      stopped: { label: '已停止', tone: 'idle' },
      exited: { label: '已退出', tone: 'idle' },
      failed: { label: '异常', tone: 'error' },
    }

    const CSS = `
.mvr-page {
  height: 100%; overflow: auto; padding: 12px 16px 20px;
  display: flex; flex-direction: column; gap: 8px; align-items: stretch;
}
.mvr-root { font-size: 12px; color: var(--dsw-alias-label-primary); }
.mvr-bar {
  display: flex; align-items: center; gap: 8px; padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
}
.mvr-bar-button {
  border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: inherit;
  border-radius: 6px; padding: 2px 8px; cursor: pointer; font-size: 12px;
}
.mvr-bar-button:hover { background: var(--dsw-alias-bg-layer-2); }
.mvr-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary); }
.mvr-dot-ok { background: var(--dsw-alias-state-success-primary); }
.mvr-dot-warn { background: var(--dsw-alias-state-warn-primary); }
.mvr-dot-error { background: var(--dsw-alias-state-error-primary); }
.mvr-title { font-weight: 600; }
.mvr-summary { color: var(--dsw-alias-label-secondary); }
.mvr-spacer { flex: 1; }
.mvr-cards { display: flex; flex-direction: column; gap: 6px; }
.mvr-card {
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1); padding: 8px 10px;
  display: flex; flex-direction: column; gap: 6px;
}
.mvr-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mvr-name { font-weight: 600; }
.mvr-meta { color: var(--dsw-alias-label-secondary); }
.mvr-url { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.mvr-actions { display: flex; gap: 6px; margin-left: auto; align-items: center; flex-wrap: wrap; }
.mvr-button {
  border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: inherit;
  border-radius: 6px; padding: 2px 10px; cursor: pointer; font-size: 12px;
}
.mvr-button:hover { background: var(--dsw-alias-bg-layer-2); }
.mvr-button:disabled { opacity: 0.5; cursor: default; }
.mvr-warn {
  border: 1px solid var(--dsw-alias-state-warn-primary); border-radius: 6px;
  padding: 4px 8px; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2); display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.mvr-build-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.mvr-build-input {
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent;
  color: inherit; padding: 2px 8px; font-size: 12px; width: 220px;
  font-family: Consolas, 'Courier New', monospace;
}
.mvr-check { display: flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-secondary); }
.mvr-logs-toolbar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.mvr-filter {
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent;
  color: inherit; padding: 2px 8px; font-size: 12px; width: 160px;
}
.mvr-logs {
  max-height: 260px; overflow: auto; border-radius: 6px; padding: 6px 8px;
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1);
  font-family: Consolas, 'Courier New', monospace; font-size: 11px; line-height: 1.5;
  white-space: pre-wrap; word-break: break-all;
}
.mvr-log-error { color: var(--dsw-alias-state-error-primary); }
.mvr-log-err { opacity: 0.85; }
.mvr-empty { color: var(--dsw-alias-label-secondary); }
.mvr-tabs { display: flex; gap: 4px; }
.mvr-tab {
  border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary);
  border-radius: 6px; padding: 3px 12px; cursor: pointer; font-size: 12px;
}
.mvr-tab-active { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); font-weight: 600; }
.mvr-form { display: flex; flex-direction: column; gap: 10px; max-width: 640px; }
.mvr-field { display: flex; flex-direction: column; gap: 3px; }
.mvr-field-label { color: var(--dsw-alias-label-primary); font-weight: 600; }
.mvr-field-hint { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.mvr-input {
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent;
  color: inherit; padding: 4px 8px; font-size: 12px; width: 100%;
  font-family: Consolas, 'Courier New', monospace;
}
.mvr-input-wide { font-family: inherit; }
.mvr-row2 { display: flex; gap: 10px; flex-wrap: wrap; }
.mvr-row2 .mvr-field { flex: 1; min-width: 180px; }
.mvr-ok { color: var(--dsw-alias-state-success-primary); }
.mvr-error-text { color: var(--dsw-alias-state-error-primary); }
.mvr-dirlist {
  max-height: 320px; overflow: auto; border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1);
}
.mvr-dirrow { padding: 5px 10px; cursor: pointer; }
.mvr-dirrow:hover { background: var(--dsw-alias-bg-layer-1); }
.mvr-picker { gap: 8px; }
.mvr-accordion { padding: 6px 10px; }
.mvr-acc-head { cursor: pointer; user-select: none; }
.mvr-acc-arrow { width: 14px; color: var(--dsw-alias-label-secondary); }
.mvr-acc-body { display: flex; flex-direction: column; gap: 6px; padding-top: 6px; }
.mvr-tree-project { display: flex; flex-direction: column; gap: 6px; }
.mvr-tree-module {
  display: flex; align-items: center; gap: 8px;
  padding: 4px 8px 4px 24px; border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
}
.mvr-tree-modname { font-weight: 600; }
.mvr-tree-busy { border-left: 3px solid var(--dsw-alias-state-warn-primary); }
.mvr-progress-row { display: flex; align-items: center; gap: 8px; }
.mvr-progress-bar {
  flex: 1; height: 6px; border-radius: 3px; overflow: hidden;
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1);
}
.mvr-progress-fill {
  height: 100%; background: var(--dsw-alias-state-warn-primary);
  transition: width 1s linear;
}
.mvr-confirm-row {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 6px;
  padding: 4px 8px; background: var(--dsw-alias-bg-layer-2);
}
.mvr-chip {
  border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary);
  border-radius: 10px; padding: 1px 8px; cursor: pointer; font-size: 11px;
}
.mvr-chip:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.mvr-chip:disabled { opacity: 0.4; cursor: default; }
.mvr-causes-box {
  max-height: 160px; overflow: auto; border-radius: 6px; padding: 4px 8px; margin-top: 4px;
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1);
  font-family: Consolas, 'Courier New', monospace; font-size: 11px;
}
.mvr-cause-line { white-space: pre-wrap; word-break: break-all; }
`

    function isLogError(text) {
      return /\[ERROR\]|BUILD FAILURE|Caused by:/.test(text)
    }

    function Dot({ tone }) {
      const cls = tone === undefined || tone === 'idle' ? 'mvr-dot' : `mvr-dot mvr-dot-${tone}`
      return h('span', { className: cls, 'aria-hidden': 'true' })
    }

    /** 侧栏面板图标（brand 色圆点 + 扳手形 SVG，参考内置 TaskManagerIcon 的尺寸约定）。 */
    function PanelIcon() {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': 'true',
        dangerouslySetInnerHTML: { __html: '<path d="M14.7 6.3a4.5 4.5 0 0 0-5.9 5.9L3 18l3 3 5.8-5.8a4.5 4.5 0 0 0 5.9-5.9l-2.9 2.9-2.1-2.1 2.9-2.9z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' },
      })
    }

    // ---- 日志视图 -----------------------------------------------------------

    function LogView({ module, logClearedAt }) {
      const [entries, setEntries] = useState(null)
      const [filter, setFilter] = useState('')
      const [autoScroll, setAutoScroll] = useState(true)
      const boxRef = useRef(null)
      const stickRef = useRef(true)

      useEffect(() => {
        let alive = true
        let since = 0
        let fails = 0
        let period = LOG_REFRESH_MS
        let lastPull = 0
        // 启动/构建成功时后端已清空实例日志缓冲（logSeq 从 0 重计）——收到重置标记就
        // 清空已累积条目并回到游标 0，避免旧日志与新日志混淆。
        if (logClearedAt !== undefined) {
          setEntries([])
          since = 0
        }
        // 单一定时器：1s 滴答，按 period 节流（退避期 10s 才真正发起请求）
        const pull = async () => {
          const now = Date.now()
          if (now - lastPull < period - 100) return
          lastPull = now
          try {
            const res = await fetch(`${API}/logs?module=${encodeURIComponent(module)}&since=${since}`)
            if (!res.ok) throw new Error('bad status')
            const payload = await res.json()
            if (!alive) return
            fails = 0
            period = LOG_REFRESH_MS
            if (payload?.ok === true) {
              since = payload.next ?? since
              const fresh = payload.lines ?? []
              if (fresh.length > 0) setEntries((prev) => [...(prev ?? []), ...fresh].slice(-MAX_LOG_ROWS))
              else setEntries((prev) => (prev === null ? [] : prev))
            }
          } catch {
            if (!alive) return
            fails += 1
            if (fails >= 3) period = BACKOFF_MS
          }
        }
        pull()
        const timer = setInterval(pull, LOG_REFRESH_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [module, logClearedAt])

      // 页面不可见时暂停轮询（定时器仍存在，回调里跳过）
      useEffect(() => {
        const onVisibility = () => { stickRef.current = document.visibilityState !== 'hidden' && autoScroll }
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      }, [autoScroll])

      const onScroll = useCallback(() => {
        const el = boxRef.current
        if (el === null || el === undefined) return
        stickRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24
        setAutoScroll(stickRef.current)
      }, [])

      useEffect(() => {
        const el = boxRef.current
        if (el !== null && el !== undefined && autoScroll) el.scrollTop = el.scrollHeight
      }, [entries, autoScroll])

      if (entries === null) return h('div', { className: 'mvr-empty' }, STRINGS.logLoading)
      const shown = filter === ''
        ? entries
        : entries.filter((e) => e.text.toLowerCase().includes(filter.toLowerCase()))
      const rows = shown.length > 0
        ? shown.map((entry) => h('div', {
            key: `${entry.seq}-${entry.ts}`,
            className: [
              isLogError(entry.text) ? 'mvr-log-error' : undefined,
              entry.channel === 'err' ? 'mvr-log-err' : undefined,
            ].filter(Boolean).join(' ') || undefined,
          }, entry.text))
        : [h('div', { key: 'empty', className: 'mvr-empty' }, STRINGS.logEmpty)]
      return h(
        'div', { className: 'mvr-logs-wrap' },
        h(
          'div', { className: 'mvr-logs-toolbar' },
          h('input', {
            className: 'mvr-filter', value: filter, placeholder: STRINGS.filter,
            onChange: (e) => setFilter(e.target.value),
          }),
          h('label', { className: 'mvr-check' },
            h('input', {
              type: 'checkbox', checked: autoScroll,
              onChange: (e) => { setAutoScroll(e.target.checked); stickRef.current = e.target.checked },
            }),
            STRINGS.autoScroll),
        ),
        h('div', { className: 'mvr-logs', ref: boxRef, onScroll }, rows),
      )
    }

    // ---- 模块卡片 -----------------------------------------------------------

    function ModuleCard({ mod, onAction, buildBefore, onToggleBuildBefore, pendingAction }) {
      const [buildArgs, setBuildArgs] = useState(() => {
        try { return window.localStorage.getItem(`mvr.buildArgs.${mod.artifactId}`) ?? 'clean install' } catch { return 'clean install' }
      })
      const [actionError, setActionError] = useState(null)
      const [confirm, setConfirm] = useState(null) // 'force' = 强杀确认条
      const [showCauses, setShowCauses] = useState(false) // 失败原因因果链展开
      const inst = mod.instance ?? null
      const status = inst?.status ?? 'idle'
      const meta = STATUS_META[status] ?? { label: status, tone: 'idle' }
      const holder = mod.portHolder ?? null
      const orphan = mod.orphan ?? null
      const busy = status === 'starting' || status === 'stopping'
      const serverIdle = status === 'idle' || status === 'stopped' || status === 'exited' || status === 'failed'
      const pending = pendingAction?.module === mod.artifactId ? pendingAction : null
      const lockAll = pending !== null

      const saveArgs = (value) => {
        setBuildArgs(value)
        try { window.localStorage.setItem(`mvr.buildArgs.${mod.artifactId}`, value) } catch { /* 隐私模式忽略 */ }
      }

      const run = (action, payload) => {
        setActionError(null)
        onAction(action, payload, (result) => {
          if (result !== null && result.ok === false) setActionError(result.hint ?? result.error ?? result.code ?? '操作失败')
        })
      }

      const pendingLabel = pending?.action === 'start'
        ? (pending.buildFirst ? '构建并启动中…' : STRINGS.starting)
        : pending?.action === 'stop' ? STRINGS.stopping
        : pending?.action === 'restart' ? '重启中…'
        : pending?.action === 'build' ? '构建中…'
        : pending?.action === 'adopt-orphan' ? '接管中…'
        : null

      // starting 期进度信息：已等待时长 + 启动超时倒计时（startTimeoutMs 默认 10 分钟）
      const startElapsed = status === 'starting' && inst?.startedAt
        ? Math.max(0, Math.round((Date.now() - inst.startedAt) / 1000))
        : null
      const startTimeoutSec = Math.round((mod.startTimeoutMs ?? 600000) / 1000)
      const startRemain = startElapsed !== null ? Math.max(0, startTimeoutSec - startElapsed) : null
      const startProgress = startElapsed !== null
        ? `已等待 ${startElapsed >= 60 ? `${Math.floor(startElapsed / 60)} 分 ${startElapsed % 60} 秒` : `${startElapsed} 秒`} · 超时还有 ${startRemain >= 60 ? `${Math.floor(startRemain / 60)} 分` : `${startRemain} 秒`}`
        : null

      return h(
        'div',
        { className: 'mvr-card' },
        h(
          'div',
          { className: 'mvr-card-head' },
          h(Dot, { tone: meta.tone }),
          h('span', { className: 'mvr-name' }, mod.artifactId),
          h('span', { className: 'mvr-meta' }, `${mod.packaging} · ${mod.goal} · 端口 ${mod.port} · ${mod.scope}`),
          h('span', { className: 'mvr-meta' }, meta.label),
          status === 'running' && inst?.url
            ? h('a', { className: 'mvr-url', href: inst.url, target: '_blank', rel: 'noreferrer' }, '打开 ↗')
            : null,
          h(
            'div',
            { className: 'mvr-actions' },
            serverIdle
              ? h('button', {
                  className: 'mvr-button', disabled: holder !== null || orphan !== null || busy || lockAll,
                  onClick: () => run('start', { module: mod.dir, buildFirst: buildBefore }),
                }, pending?.action === 'start' ? pendingLabel : STRINGS.start)
              : null,
            serverIdle && (holder !== null || orphan !== null)
              ? h('button', {
                  className: 'mvr-button', disabled: lockAll,
                  onClick: () => setConfirm('force'),
                }, pending?.action === 'start' ? pendingLabel : STRINGS.forceStart)
              : null,
            !serverIdle
              ? h('button', {
                  className: 'mvr-button', disabled: busy || lockAll,
                  onClick: () => run('stop', { module: mod.dir }),
                }, pending?.action === 'stop' ? pendingLabel : (status === 'stopping' ? STRINGS.stopping : STRINGS.stop))
              : null,
            !serverIdle
              ? h('button', {
                  className: 'mvr-button', disabled: busy || lockAll,
                  onClick: () => run('restart', { module: mod.dir }),
                }, pending?.action === 'restart' ? pendingLabel : STRINGS.restart)
              : null,
            h('button', { className: 'mvr-button', onClick: () => onAction('toggle-logs', { module: mod.dir }) }, STRINGS.logs),
          ),
        ),
        pending !== null
          ? h('div', { className: 'mvr-meta' }, `${pendingLabel} 已提交给后端，首次启动需要编译，可点「日志」实时查看进度`)
          : null,
        status === 'starting'
          ? h('div', { className: 'mvr-progress-row' },
              h('div', { className: 'mvr-progress-bar' },
                h('div', {
                  className: 'mvr-progress-fill',
                  style: { width: `${startElapsed !== null ? Math.min(95, (startElapsed / startTimeoutSec) * 100) : 5}%` },
                })),
              h('span', { className: 'mvr-meta' }, startProgress ?? ''))
          : null,
        actionError !== null
          ? h('div', { className: 'mvr-log-error' }, `操作未执行：${actionError}`)
          : null,
        confirm === 'force' && holder !== null
          ? h(
              'div', { className: 'mvr-confirm-row' },
              h('span', { className: 'mvr-log-error' },
                `⚠ 确认强杀 PID ${holder.pid}${holder.name ? `（${holder.name}）` : ''}？这会终止该进程，如果是别的工程的调试会话将被打断。`),
              h('button', { className: 'mvr-button', onClick: () => { setConfirm(null); run('start', { module: mod.dir, force: true }) } }, '确认强杀'),
              h('button', { className: 'mvr-button', onClick: () => setConfirm(null) }, '取消'),
            )
          : null,
        inst?.failureReason
          ? h('div', { className: 'mvr-log-error' },
              h('span', { onClick: () => setShowCauses((v) => !v), style: { cursor: 'pointer', textDecoration: 'underline' } },
                `失败原因：${inst.failureReason}（${showCauses ? '收起' : '点击展开因果链'}）`),
              showCauses ? h('div', { className: 'mvr-causes' }, h(CausesList, { module: mod.artifactId })) : null)
          : null,
        orphan !== null
          ? h(
              'div', { className: 'mvr-warn' },
              `⚠ ${STRINGS.adoptHint} (PID ${orphan.pid} · ${orphan.name ?? 'unknown'})`,
              h('button', { className: 'mvr-button', onClick: () => onAction('adopt-orphan', { module: mod.dir }) }, STRINGS.adopt),
            )
          : (holder !== null
              ? h(
                  'div', { className: 'mvr-warn' },
                  `⚠ 端口 ${mod.port} 被占用`,
                  holder.pid !== null ? `PID ${holder.pid}${holder.name ? `（${holder.name}）` : ''}` : '',
                  h('span', { className: 'mvr-meta' }, '可「强杀并启动」或自行处理后重试'),
                )
              : null),
        h(
          'div', { className: 'mvr-build-row' },
          ['clean', 'compile', 'package', 'install'].map((phase) => h('button', {
            key: phase, className: 'mvr-chip', disabled: lockAll,
            title: `追加 ${phase} 到构建参数`,
            onClick: () => {
              const cur = buildArgs.trim()
              if (cur.split(/\s+/).includes(phase)) return
              saveArgs(cur === '' ? phase : `${cur} ${phase}`)
            },
          }, phase)),
        ),
        h(
          'div', { className: 'mvr-build-row' },
          h('input', {
            className: 'mvr-build-input', value: buildArgs,
            placeholder: STRINGS.buildPlaceholder,
            disabled: lockAll,
            onChange: (e) => saveArgs(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter' && !lockAll) run('build', { module: mod.dir, args: buildArgs }) },
          }),
          h('button', {
            className: 'mvr-button', disabled: lockAll,
            onClick: () => run('build', { module: mod.dir, args: buildArgs }),
          }, pending?.action === 'build' ? pendingLabel : STRINGS.buildBtn),
          h('label', { className: 'mvr-check' },
            h('input', { type: 'checkbox', checked: buildBefore, disabled: lockAll, onChange: () => onToggleBuildBefore(mod.artifactId) }),
            STRINGS.buildBeforeStart),
        ),
        h(ArtifactRow, { module: mod.artifactId, packaging: mod.packaging, status }),
      )
    }

    /** 构建产物行：status 为 exited/failed 时展示 target 下的 war/jar（名称/大小/时间戳）。 */
    function ArtifactRow({ module, packaging, status }) {
      const [art, setArt] = useState(null)
      useEffect(() => {
        let alive = true
        if (!['exited', 'failed', 'running'].includes(status)) return undefined
        fetch(`${API}/artifact?module=${encodeURIComponent(module)}`)
          .then((r) => r.json())
          .then((p) => { if (alive && p?.ok === true) setArt(p) })
          .catch(() => { })
        return () => { alive = false }
      }, [module, status])
      if (art === null || (art.artifacts ?? []).length === 0) return null
      return h('div', { className: 'mvr-meta' },
        '📦 产物：',
        art.artifacts.map((a, i) => h('span', { key: a.name },
          i > 0 ? ' · ' : null,
          `${a.name}（${a.sizeMB}MB，${new Date(a.mtime).toLocaleTimeString('zh-CN')}）`)))
    }

    /** 失败因果链列表（点击 failureReason 展开后拉取）。 */
    function CausesList({ module }) {
      const [causes, setCauses] = useState(null)
      useEffect(() => {
        let alive = true
        fetch(`${API}/failure-detail?module=${encodeURIComponent(module)}`)
          .then((r) => r.json())
          .then((p) => { if (alive && p?.ok === true) setCauses(p.causes ?? []) })
          .catch(() => { if (alive) setCauses(['读取失败详情失败']) })
        return () => { alive = false }
      }, [module])
      if (causes === null) return h('div', { className: 'mvr-meta' }, '检索因果链中…')
      if (causes.length === 0) return h('div', { className: 'mvr-meta' }, '（日志尾部 500 行内没有 [ERROR]/异常关键行——失败细节可能在更早的输出里，可用日志过滤框检索）')
      return h('div', { className: 'mvr-causes-box' },
        causes.map((c, i) => h('div', { key: i, className: 'mvr-cause-line' }, c)))
    }

    // ---- 根构建卡片（有构建任务时出现） --------------------------------------

    function BuildCard({ build, onAction }) {
      const meta = STATUS_META[build.status] ?? { label: build.status, tone: 'idle' }
      const tone = build.status === 'exited' ? 'ok' : build.status === 'failed' ? 'error' : build.status === 'starting' ? 'warn' : 'idle'
      return h(
        'div', { className: 'mvr-card' },
        h(
          'div', { className: 'mvr-card-head' },
          h(Dot, { tone }),
          h('span', { className: 'mvr-name' }, `构建 · ${build.name}`),
          h('span', { className: 'mvr-meta' }, `${build.buildArgs ?? ''} · ${meta.label}`),
          build.exitCode !== null && build.exitCode !== undefined ? h('span', { className: 'mvr-meta' }, `exit ${build.exitCode}`) : null,
          h(
            'div', { className: 'mvr-actions' },
            h('button', { className: 'mvr-button', onClick: () => onAction('toggle-logs', { module: build.name }) }, STRINGS.logs),
          ),
        ),
        build.failureReason ? h('div', { className: 'mvr-log-error' }, `失败原因：${build.failureReason}`) : null,
      )
    }

    // ---- 设置页 ---------------------------------------------------------------

    function SettingsView({ onSaved }) {
      const [form, setForm] = useState(null)     // null=加载中
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState(null) // { tone: 'ok'|'error', text }

      useEffect(() => {
        let alive = true
        fetch(`${API}/settings`)
          .then((r) => r.json())
          .then((payload) => { if (alive && payload?.ok === true) setForm(payload.settings) })
          .catch(() => { if (alive) setNotice({ tone: 'error', text: '加载设置失败（连接已断开？）' }) })
        return () => { alive = false }
      }, [])

      const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }))

      const save = async () => {
        setSaving(true)
        setNotice(null)
        try {
          const res = await fetch(`${API}/action`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'save-settings', settings: form }),
          })
          const payload = await res.json().catch(() => null)
          if (payload?.ok === true) {
            setNotice({ tone: payload.persisted === true ? 'ok' : 'warn',
              text: payload.persisted === true ? STRINGS.settingsSaved : `${STRINGS.settingsSessionOnly}：${payload.reason ?? ''}` })
            onSaved?.()
          } else {
            setNotice({ tone: 'error', text: `保存失败：${payload?.reason ?? payload?.error ?? '未知原因'}` })
          }
        } catch {
          setNotice({ tone: 'error', text: '保存请求失败（网络/连接异常）' })
        }
        setSaving(false)
      }

      if (form === null) return h('div', { className: 'mvr-empty' }, '设置加载中…')

      const textField = (key, label, hint, wide) => h(
        'div', { className: 'mvr-field' },
        h('span', { className: 'mvr-field-label' }, label),
        h('input', {
          className: 'mvr-input' + (wide ? ' mvr-input-wide' : ''),
          value: form[key] ?? '',
          onChange: (e) => setField(key, e.target.value),
        }),
        h('span', { className: 'mvr-field-hint' }, hint),
      )

      const numField = (key, label, hint) => h(
        'div', { className: 'mvr-field' },
        h('span', { className: 'mvr-field-label' }, label),
        h('input', {
          className: 'mvr-input', type: 'number',
          value: form[key] ?? '',
          onChange: (e) => setField(key, e.target.value),
        }),
        h('span', { className: 'mvr-field-hint' }, hint),
      )

      return h(
        'div', { className: 'mvr-form' },
        textField('workspaceRoot', STRINGS.fWorkspaceRoot, STRINGS.fWorkspaceRootHint, true),
        textField('mvnPath', STRINGS.fMvnPath, `${STRINGS.fMvnPathHint} · ${STRINGS.fMvnResolved}: ${form.mvnResolved ?? '（未解析）'}`, true),
        textField('settingsFile', STRINGS.fSettingsFile, STRINGS.fSettingsFileHint, true),
        textField('localRepository', STRINGS.fLocalRepository, STRINGS.fLocalRepositoryHint, true),
        h('label', { className: 'mvr-check' },
          h('input', {
            type: 'checkbox', checked: form.hotDeploy === true,
            onChange: (e) => setField('hotDeploy', e.target.checked),
          }),
          STRINGS.fHotDeploy),
        h('span', { className: 'mvr-field-hint' }, STRINGS.fHotDeployHint),
        textField('jrebelAgentPath', STRINGS.fJrebelAgentPath, STRINGS.fJrebelAgentPathHint, true),
        textField('extraArgs', STRINGS.fExtraArgs, STRINGS.fExtraArgsHint, true),
        textField('buildArgs', STRINGS.fBuildArgs, STRINGS.buildPlaceholder),
        h('label', { className: 'mvr-check' },
          h('input', {
            type: 'checkbox', checked: form.buildBeforeStart === true,
            onChange: (e) => setField('buildBeforeStart', e.target.checked),
          }),
          STRINGS.fBuildBeforeStart),
        h(
          'div', { className: 'mvr-row2' },
          numField('logBufferLines', STRINGS.fLogBufferLines, '100 ~ 100000'),
          numField('healthIntervalMs', STRINGS.fHealthIntervalMs, '500 ~ 60000'),
          numField('startTimeoutMs', STRINGS.fStartTimeoutMs, '10000 ~ 3600000'),
          numField('stopWaitMs', STRINGS.fStopWaitMs, '2000 ~ 120000'),
          numField('maxScanDepth', STRINGS.fMaxScanDepth, '1 ~ 10'),
        ),
        h(
          'div', { className: 'mvr-build-row' },
          h('button', { className: 'mvr-button', disabled: saving, onClick: save },
            saving ? STRINGS.settingsSaving : STRINGS.settingsSave),
        ),
        notice !== null
          ? h('div', { className: notice.tone === 'error' ? 'mvr-error-text' : notice.tone === 'ok' ? 'mvr-ok' : 'mvr-meta' }, notice.text)
          : null,
      )
    }

    // ---- 文件夹选择：直接弹系统原生对话框；失败时展开手输后备卡片 ----

    /** 直接发起一次系统原生目录选择（uiWorkspace.pickDirectory）。
     * 返回选中的绝对路径；取消/失败/服务缺失返回 null（并按需设置手输后备提示）。 */
    async function pickNativeDirectory() {
      if (uiWorkspaceRef === null) return null
      try {
        const picked = await uiWorkspaceRef.pickDirectory()
        if (picked === null || picked === undefined || picked === '') return null // 用户取消
        return picked
      } catch {
        return null
      }
    }

    // ---- 独立面板页（侧栏入口的主区视图） ---------------------------------------

    // 组件卸载不丢数据：切换页签/侧栏时 StandalonePage 会重新挂载，
    // 模块级缓存让上次加载的工程列表/详情立即渲染（后台静默刷新），不再闪「加载中/（无）」。
    const pageCache = { projects: null, detail: {} }

    function StandalonePage() {
      const [view, setView] = useState({ kind: 'projects' })
      const [projects, setProjects] = useState(pageCache.projects) // null=首次打开还没拿到过数据
      const [projectDetailCache, setProjectDetailCache] = useState(pageCache.detail)
      const [data, setData] = useState(null)
      const [logModule, setLogModule] = useState(null)
      const [pendingAction, setPendingAction] = useState(null)
      const [scanning, setScanning] = useState(false)
      const [scanError, setScanError] = useState(null)
      const [confirmRemove, setConfirmRemove] = useState(null) // 正在确认移除的工程目录
      const [manualDir, setManualDir] = useState('F:\\')
      const [addState, setAddState] = useState(null) // 添加流程状态：null | 'adding' | 'added'
      const [checkedModules, setCheckedModules] = useState([]) // 扫描结果页勾选的模块 artifactId
      const [accOpen, setAccOpen] = useState({}) // 手风琴展开状态（按组名；默认
      const [expandedProjects, setExpandedProjects] = useState([]) // 就地展开模块树的工程目录
      const [treeKillConfirm, setTreeKillConfirm] = useState(null) // 树形视图一键杀死确认：模块目录
      const [buildBeforeMap, setBuildBeforeMap] = useState(() => {
        try { return JSON.parse(window.localStorage.getItem('mvr.buildBefore') ?? '{}') } catch { return {} }
      })

      /** 更新工程详情缓存：state 与模块级缓存同步（重挂载不丢数据）。 */
      const updateDetailCache = (updater) => {
        setProjectDetailCache((prev) => {
          const next = updater(prev)
          pageCache.detail = next
          return next
        })
      }

      const loadProjects = useCallback(async () => {
        try {
          const res = await fetch(`${API}/scanned-projects`)
          const payload = await res.json()
          if (payload?.ok === true) {
            const list = payload.projects ?? []
            setProjects(list)
            pageCache.projects = list // 写入模块级缓存：下次挂载立即可渲染
          }
        } catch { /* 静默重试 */ }
      }, [])

      // 就地展开的工程：模块数据三级来源（零等待渲染）——
      // ① projectDetailCache（scan-dir 返回，含 portHolder/orphan 细节）
      // ② scanned-projects 列表里该工程的 modules（artifactId/port/status 齐全，立即渲染）
      // ③ 都没有 → null（渲染加载中），并触发 scan-dir 拉取补全
      // expandedProjects 的键是 `${组名}|${工程目录}`（防两组联动）——所有读写都必须先剥前缀！
      const stripExpandKey = (key) => String(key).includes('|') ? String(key).slice(String(key).indexOf('|') + 1) : String(key)
      const moduleDetail = (dir) => {
        const cached = projectDetailCache[dir]
        if (cached !== undefined) return cached
        const norm = String(dir).toLowerCase().replace(/[\\/]+$/, '')
        const fromList = (projects ?? []).find((p) => String(p.dir ?? '').toLowerCase().replace(/[\\/]+$/, '') === norm)
        if (fromList !== undefined) {
          return {
            workspaceRoot: fromList.dir,
            // 回退数据同样构造 starting 视图：summaries 标了 starting 的模块（孤儿/占用推断）
            // 在树形里也要按运行相关展示，与摘要口径一致
            modules: (fromList.modules ?? []).map((m) => ({
              ...m,
              dir: m.dir ?? '',
              instance: m.status === 'starting' || m.status === 'running' ? { status: m.status } : null,
              orphan: null,
              portHolder: null,
            })),
          }
        }
        return null
      }
      const detailInFlight = useRef(new Set()) // 拉取去重（防失败目录无限重试）
      useEffect(() => {
        // 键剥前缀得到真实工程目录；缓存键仍用真实目录（两组共享同一份数据没问题——
        // 详情是工程级数据，与展示无关；联动 bug 只存在于展开状态键）
        const pending = expandedProjects
          .map((key) => stripExpandKey(key))
          .filter((dir, i, arr) => arr.indexOf(dir) === i)
          .filter((dir) => projectDetailCache[dir] === undefined && !detailInFlight.current.has(dir))
        if (pending.length === 0) return
        pending.forEach((dir) => {
          detailInFlight.current.add(dir)
          fetch(`${API}/scan-dir?dir=${encodeURIComponent(dir)}`)
            .then((r) => r.json())
            .then((payload) => {
              updateDetailCache((prev) => ({ ...prev, [dir]: payload?.ok === true ? payload : { modules: [], error: payload?.error ?? '扫描失败' } }))
            })
            .catch(() => {
              updateDetailCache((prev) => ({ ...prev, [dir]: { modules: [], error: '加载失败' } }))
            })
            .finally(() => { detailInFlight.current.delete(dir) })
        })
      }, [expandedProjects])
      // 已展开工程的运行状态静默轮询（2s）：只刷新有缓存的目录，直接覆盖缓存
      useEffect(() => {
        if (expandedProjects.length === 0 || document.visibilityState === 'hidden') return undefined
        const timer = setInterval(() => {
          const dirs = [...new Set(expandedProjects.map((key) => stripExpandKey(key)))]
          dirs.forEach((dir) => {
            fetch(`${API}/scan-dir?dir=${encodeURIComponent(dir)}`)
              .then((r) => r.json())
              .then((payload) => {
                if (payload?.ok === true) updateDetailCache((prev) => ({ ...prev, [dir]: payload }))
              })
              .catch(() => { /* 静默 */ })
          })
        }, STATE_REFRESH_MS)
        return () => clearInterval(timer)
      }, [expandedProjects])

      useEffect(() => {
        if (view.kind === 'projects') {
          loadProjects()
          const timer = setInterval(loadProjects, STATE_REFRESH_MS)
          return () => clearInterval(timer)
        }
        if (view.kind !== 'project' || document.visibilityState === 'hidden') return undefined
        // 工程视图：对当前目录做轻量轮询（scan-dir 带持久化扫描缓存，命中缓存时毫秒级）
        const pull = async () => {
          try {
            const res = await fetch(`${API}/scan-dir?dir=${encodeURIComponent(view.dir)}`)
            if (!res.ok) { setScanError(`扫描接口返回 HTTP ${res.status}`); return }
            const payload = await res.json()
            if (payload?.ok === true) {
              setData(payload)
              setScanError(null)
            } else {
              setScanError(payload?.error ?? '扫描失败（目录不存在或无 pom.xml）')
            }
          } catch (error) {
            setScanError(`扫描请求失败：${String(error?.message ?? error)}`)
          }
        }
        pull()
        const timer = setInterval(pull, STATE_REFRESH_MS)
        return () => clearInterval(timer)
      }, [view])

      // 启动/构建成功时标记「该目录日志已重置」，LogView 监听此标记清空旧条目从 0 开始
      const markLogReset = (moduleKey) => {
        updateDetailCache((prev) => {
          const d = prev[moduleKey]
          if (d === undefined) return prev
          return { ...prev, [moduleKey]: { ...d, logClearedAt: Date.now() } }
        })
      }

      const onAction = useCallback(async (action, payload, onSettled) => {
        if (action === 'toggle-logs') {
          setLogModule((prev) => (prev === payload.module ? null : payload.module))
          return
        }
        const moduleKey = payload.module ?? 'root'
        setPendingAction({ action, module: moduleKey, buildFirst: payload.buildFirst === true })
        let result = null
        try {
          const res = await fetch(`${API}/action`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...payload }),
          })
          result = await res.json().catch(() => null)
        } catch { result = null }
        setPendingAction(null)
        if (onSettled !== undefined) onSettled(result)
        if (result !== null && result.ok === true) {
          if (action === 'start' || action === 'build' || action === 'adopt-orphan') {
            markLogReset(moduleKey)
            setLogModule(moduleKey) // 成功提交即自动展开日志，进度立即可见
          }
        }
      }, [])

      const pickDir = (dir) => {
        setScanning(true)
        setScanError(null)
        setCheckedModules([])
        setAddState(null)
        fetch(`${API}/scan-dir?dir=${encodeURIComponent(dir)}`)
          .then((r) => r.json())
          .then((payload) => {
            // 无论扫出多少模块都进入扫描结果页（勾选添加；0 模块也有明确提示）
            setData(payload?.ok === true ? payload : { modules: [] })
            setView({ kind: 'scan', dir: payload?.workspaceRoot ?? dir })
            if (payload?.ok !== true) setScanError(payload?.error ?? '扫描失败')
          })
          .catch(() => {
            setScanError('扫描请求失败')
            setView({ kind: 'projects' })
          })
          .finally(() => setScanning(false))
      }

      /** 「+ 选择目录」一步到位：立即弹系统原生对话框；取消则停留当前页什么都不发生；
       * 服务缺失/失败时展开手输路径行。 */
      const pickDirect = async () => {
        setScanning(true)
        setScanError(null)
        if (uiWorkspaceRef === null) {
          // 服务缺失：展开手输后备
          setScanning(false)
          setView({ kind: 'picker' })
          return
        }
        let picked = null
        try {
          picked = await uiWorkspaceRef.pickDirectory()
        } catch {
          picked = null // 用户取消或选择器失败：不切视图
        }
        setScanning(false)
        if (picked !== null && picked !== undefined && picked !== '') pickDir(picked)
        // picked === null（取消）：停留当前视图，无任何切换
      }

      const modules = data?.modules ?? []
      const loaded = data !== null

      // ---- 项目列表首页：双手风琴（正在运行 / 已添加），支持切到设置页 ----
      if (view.kind === 'projects') {
        const showSettings = view.settings === true
        // 「正在运行」= 当前有 running 或 starting 模块的工程
        const isActive = (p) => p.runningCount > 0 || p.modules.some((m) => m.status === 'starting')
        const running = (projects ?? []).filter(isActive)
        const idle = projects ?? []
        const expandedSet = new Set(expandedProjects)
        // 展开状态键 = 组名|工程目录：两个组可能包含同一个工程，展开状态必须互不影响
        const toggleProject = (groupKey, dir) => {
          const key = `${groupKey}|${dir}`
          setExpandedProjects((prev) => (prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key]))
        }
        const accordion = (groupKey, title, items, tone, defaultOpen) => h(
          'div', { className: 'mvr-card mvr-accordion' },
          h(
            'div', {
              className: 'mvr-card-head mvr-acc-head',
              onClick: () => setAccOpen((prev) => ({ ...prev, [title]: !(prev[title] ?? defaultOpen) })),
            },
            h('span', { className: 'mvr-acc-arrow' }, (accOpen[title] ?? defaultOpen) ? '▾' : '▸'),
            h(Dot, { tone }),
            h('span', { className: 'mvr-name' }, title),
            h('span', { className: 'mvr-meta' }, `${items.length} 个工程`),
          ),
          (accOpen[title] ?? defaultOpen) && items.length > 0
            ? h('div', { className: 'mvr-acc-body' },
                items.map((p) => {
                  const expandKey = `${groupKey}|${p.dir}`
                  const isOpen = expandedSet.has(expandKey)
                  const detail = moduleDetail(p.dir) // 工程模块数据：展开时按需拉取（有缓存则毫秒回）
                  return h('div', { key: expandKey, className: 'mvr-tree-project' },
                    h(
                      'div', { className: 'mvr-card mvr-dirrow' },
                      h(
                        'div', {
                          className: 'mvr-card-head mvr-acc-head',
                          onClick: () => toggleProject(groupKey, p.dir),
                        },
                        h('span', { className: 'mvr-acc-arrow' }, isOpen ? '▾' : '▸'),
                        h(Dot, { tone: p.runningCount > 0 ? 'ok' : 'idle' }),
                        h('span', { className: 'mvr-name' }, p.dir.split(/[\\/]/).pop()),
                        h('div', { className: 'mvr-actions' },
                          h('span', { className: 'mvr-meta' },
                            p.runningCount > 0 ? `${p.runningCount} 运行中 · ${p.modules.length} 个模块` : `${p.modules.length} 个模块 · 未运行`),
                          h('button', {
                            className: 'mvr-button',
                            onClick: (e) => {
                              e.stopPropagation()
                              setConfirmRemove(confirmRemove === p.dir ? null : p.dir)
                            },
                          }, '移除'),
                        ),
                      ),
                      confirmRemove === p.dir
                        ? h(
                            'div', { className: 'mvr-confirm-row', onClick: (e) => e.stopPropagation() },
                            h('span', { className: 'mvr-meta' }, `从清单移除「${p.dir.split(/[\\/]/).pop()}」？（不会停止运行中的服务，也不删除工程文件）`),
                            h('button', { className: 'mvr-button', onClick: () => {
                              fetch(`${API}/action`, {
                                method: 'POST',
                                headers: { 'content-type': 'application/json' },
                                body: JSON.stringify({ action: 'forget-project', dir: p.dir }),
                              }).then(loadProjects)
                              setConfirmRemove(null)
                            } }, '确认移除'),
                            h('button', { className: 'mvr-button', onClick: () => setConfirmRemove(null) }, '取消'),
                          )
                        : null,
                      h('div', { className: 'mvr-meta' },
                        p.modules.map((m) => `${m.artifactId}（${STATUS_META[m.status]?.label ?? m.status}）`).join(' · ')),
                    ),
                    isOpen
                      ? h('div', { className: 'mvr-acc-body' },
                          detail !== null
                            ? (() => {
                                // 「正在运行」组的树形只展示运行相关模块（running/starting/端口占用/孤儿），
                                // 未启动的不占屏——全部未运行时给一行提示。
                                const activeMods = (detail.modules ?? []).filter((mod) => {
                                  const st = mod.instance?.status ?? 'idle'
                                  return ['running', 'starting'].includes(st) || mod.portHolder !== null || mod.orphan !== null
                                })
                                if (activeMods.length === 0) {
                                  return [h('div', { key: 'noactive', className: 'mvr-empty' }, '该工程当前没有运行中的模块（可在「📂 已添加」组查看全部模块）')]
                                }
                                return activeMods.map((mod) => {
                                  const st = mod.instance?.status ?? 'idle'
                                  const canStop = ['running', 'starting'].includes(st)
                                  const startElapsed = st === 'starting' && mod.instance?.startedAt
                                    ? Math.max(0, Math.round((Date.now() - mod.instance.startedAt) / 1000))
                                    : null
                                  const timeoutSec = 600
                                  const remain = startElapsed !== null ? Math.max(0, timeoutSec - startElapsed) : null
                                  // 打开地址：running 用后端探测到的实例 URL；starting 时展示预期地址
                                  // （healthUrl = http://127.0.0.1:<port><contextPath>）
                                  const openUrl = st === 'running' ? (mod.instance?.url ?? null) : (st === 'starting' ? (mod.healthUrl ?? null) : null)
                                  return h('div', { key: mod.dir, className: 'mvr-tree-wrap' },
                                    h('div', { className: 'mvr-tree-module' + (mod.portHolder !== null ? ' mvr-tree-busy' : '') },
                                      h('span', { className: 'mvr-dot ' + (st === 'running' ? 'mvr-dot-ok' : st === 'starting' ? 'mvr-dot-warn' : st === 'failed' ? 'mvr-dot-error' : mod.portHolder !== null ? 'mvr-dot-warn' : 'mvr-dot') }),
                                      h('span', { className: 'mvr-tree-modname' }, mod.artifactId),
                                      h('span', { className: 'mvr-meta' }, `端口 ${mod.port}`),
                                      h('span', { className: 'mvr-meta mvr-spacer' },
                                        mod.portHolder !== null
                                          ? `🚫 端口被占${mod.portHolder.pid !== null ? `（PID ${mod.portHolder.pid}${mod.portHolder.name ? ` · ${mod.portHolder.name}` : ''}）` : ''}`
                                          : mod.orphan !== null
                                            ? `⚠ 上次残留进程（PID ${mod.orphan.pid}）`
                                            : (st === 'starting' ? '启动中 · 端口探测中…' : (STATUS_META[st]?.label ?? st))),
                                      canStop ? h('button', { className: 'mvr-button', onClick: () => onAction('stop', { module: mod.dir }) }, '停止') : null,
                                      mod.portHolder !== null && mod.portHolder.pid !== null
                                        ? h('button', { className: 'mvr-button', onClick: () => setTreeKillConfirm(treeKillConfirm === mod.dir ? null : mod.dir) }, '一键杀死')
                                        : null,
                                      mod.orphan !== null
                                        ? h('button', { className: 'mvr-button', onClick: () => onAction('adopt-orphan', { module: mod.dir }) }, '接管并停止')
                                        : null,
                                      h('button', { className: 'mvr-button', onClick: () => onAction('build', { module: mod.dir, args: 'clean install' }) }, '构建'),
                                      h('button', { className: 'mvr-button', onClick: () => onAction('toggle-logs', { module: mod.dir }) }, '日志'),
                                    ),
                                    openUrl !== null
                                      ? h('div', { className: 'mvr-meta' }, h('a', { className: 'mvr-url', href: openUrl, target: '_blank', rel: 'noreferrer' }, `打开 ↗ ${openUrl}`))
                                      : null,
                                    treeKillConfirm === mod.dir && mod.portHolder !== null
                                      ? h('div', { className: 'mvr-confirm-row' },
                                          h('span', { className: 'mvr-log-error' },
                                            `⚠ 强杀端口 ${mod.port} 的占用进程 PID ${mod.portHolder.pid}${mod.portHolder.name ? `（${mod.portHolder.name}）` : ''}？如果是其他工程的调试会话将被打断。`),
                                          h('button', { className: 'mvr-button', onClick: () => {
                                            setTreeKillConfirm(null)
                                            onAction('start', { module: mod.dir, force: true })
                                          } }, '确认强杀并启动'),
                                          h('button', { className: 'mvr-button', onClick: () => setTreeKillConfirm(null) }, '取消'),
                                        )
                                      : null,
                                    st === 'starting' && startElapsed !== null
                                      ? h('div', { className: 'mvr-progress-row' },
                                          h('div', { className: 'mvr-progress-bar' },
                                            h('div', { className: 'mvr-progress-fill', style: { width: `${Math.min(95, (startElapsed / timeoutSec) * 100)}%` } })),
                                          h('span', { className: 'mvr-meta' }, `已等待 ${startElapsed} 秒 · 超时还有 ${remain >= 60 ? `${Math.floor(remain / 60)} 分` : `${remain} 秒`}`))
                                      : null,
                                    mod.instance?.failureReason
                                      ? h('div', { className: 'mvr-log-error' }, `失败原因：${mod.instance.failureReason}`)
                                      : null,
                                    logModule === mod.dir ? h(LogView, { module: mod.dir, logClearedAt: projectDetailCache[mod.dir]?.logClearedAt }) : null,
                                  )
                                })
                              })()
                            : [h('div', { key: 'ld', className: 'mvr-empty' }, '模块清单加载中…')],
                        )
                      : null,
                  )
                }))
            : ((accOpen[title] ?? defaultOpen) && items.length === 0
                ? h('div', { className: 'mvr-acc-body' }, h('div', { className: 'mvr-empty' }, '（无）'))
                : null),
          )
        return h(
          'div', { className: 'mvr-root mvr-page' },
          h('style', null, CSS),
          h(
            'div', { className: 'mvr-bar' },
            h('span', { className: 'mvr-title' }, STRINGS.title),
            h('span', { className: 'mvr-meta' }, projects === null ? '加载中…' : (running.length > 0 ? `${running.length} 个工程运行中` : '没有运行中的工程')),
            h('span', { className: 'mvr-spacer' }),
            h('button', { className: 'mvr-bar-button', onClick: () => setView((prev) => ({ ...prev, settings: !(prev.settings === true) })) }, view.settings === true ? '返回工程' : '⚙ 设置'),
            h('button', { className: 'mvr-bar-button', onClick: pickDirect, disabled: scanning }, scanning ? '扫描中…' : '+ 选择目录'),
          ),
          scanError !== null && view.kind === 'projects'
            ? h('div', { className: 'mvr-error-text' }, scanError)
            : null,
          showSettings
            ? h(SettingsView, { onSaved: loadProjects })
            : h(
                'div', { className: 'mvr-cards' },
                accordion('running', '▶ 正在运行', running, 'ok', true),
                // 「已添加」= 全部添加过的工程（运行状态在条目内以圆点/文字标识）
                accordion('added', '📂 已添加', idle, 'idle', true),
              ),
        )
      }

      // ---- 手输路径后备（原生对话框不可用时由 pickDirect 切入） ----
      if (view.kind === 'picker') {
        return h(
          'div', { className: 'mvr-root mvr-page' },
          h('style', null, CSS),
          h(
            'div', { className: 'mvr-bar' },
            h('button', { className: 'mvr-bar-button', onClick: () => setView({ kind: 'projects' }) }, '← 工程列表'),
            h('span', { className: 'mvr-name' }, '手输工程目录'),
          ),
          h('div', { className: 'mvr-card' },
            h('div', { className: 'mvr-build-row' },
              h('input', {
                className: 'mvr-input', value: manualDir,
                placeholder: '如 F:\\岳阳\\综管',
                onChange: (e) => setManualDir(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter' && manualDir) pickDir(manualDir) },
              }),
              h('button', { className: 'mvr-button', onClick: () => pickDir(manualDir) }, '扫描此目录'),
            ),
            scanError !== null ? h('div', { className: 'mvr-error-text' }, scanError) : null,
          ),
        )
      }

      // ---- 扫描结果页（纯发现+勾选+添加，不含运行功能；运行都回到工程列表做） ----
      if (view.kind === 'scan') {
        const scanMods = data?.modules ?? []
        const scanLoaded = data !== null
        // 勾选 key 用模块目录（唯一）：同名 artifactId 存在于不同子目录时不会互相联动
        const checkedSet = new Set(checkedModules)
        const toggleCheck = (dirKey) => {
          setCheckedModules((prev) => (prev.includes(dirKey) ? prev.filter((x) => x !== dirKey) : [...prev, dirKey]))
        }
        const addChecked = () => {
          setAddState('adding')
          // 勾选的模块目录清单随工程条目记录：工程列表/视图只展示勾选的模块
          fetch(`${API}/action`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'add-project',
              dir: checkedModules[0] ?? view.dir,
              scanRoot: view.dir,
              moduleDirs: checkedModules,
            }),
          })
            .then((r) => r.json())
            .then((payload) => {
              const ok = payload?.ok === true
              setAddState(ok ? 'added' : null)
              setCheckedModules([])
              loadProjects()
              if (ok) {
                // 添加成功：自动返回工程列表（新工程已置顶可见）
                setTimeout(() => setView({ kind: 'projects' }), 600)
              } else {
                setScanError(payload?.error ?? '添加失败')
              }
            })
            .catch(() => { setAddState(null); setScanError('添加请求失败') })
        }
        const allChecked = scanMods.length > 0 && scanMods.every((m) => checkedSet.has(m.dir))
        return h(
          'div', { className: 'mvr-root mvr-page' },
          h('style', null, CSS),
          h(
            'div', { className: 'mvr-bar' },
            h('button', { className: 'mvr-bar-button', onClick: () => setView({ kind: 'projects' }) }, '← 工程列表'),
            h('span', { className: 'mvr-name' }, '扫描结果'),
            h('span', { className: 'mvr-meta' }, view.dir),
            h('span', { className: 'mvr-spacer' }),
            h('button', { className: 'mvr-bar-button', onClick: () => pickDirect() }, '换一个目录'),
          ),
          scanError !== null ? h('div', { className: 'mvr-error-text' }, scanError) : null,
          scanning ? h('div', { className: 'mvr-empty' }, '扫描中…') : null,
          scanLoaded && !scanning
            ? h(
                'div', { className: 'mvr-cards' },
                scanMods.length === 0
                  ? h('div', { className: 'mvr-card' }, h('div', { className: 'mvr-empty' }, '该目录下未发现可运行的 Maven 模块（找找子目录，或确认工程含 tomcat7/jetty/spring-boot 插件）'))
                  : [
                      h('div', { key: 'head', className: 'mvr-card' },
                        h('label', { className: 'mvr-check' },
                          h('input', {
                            type: 'checkbox',
                            checked: allChecked,
                            onChange: () => setCheckedModules(allChecked ? [] : scanMods.map((m) => m.dir)),
                          }),
                          `全选（${scanMods.length} 个模块）`),
                        h('span', { className: 'mvr-spacer' }),
                        h('button', {
                          className: 'mvr-button', disabled: checkedModules.length === 0 || addState === 'adding',
                          onClick: addChecked,
                        }, addState === 'adding' ? '添加中…' : `➕ 添加选中的 ${checkedModules.length} 个工程`),
                        addState === 'added' ? h('span', { className: 'mvr-ok' }, '✔ 已添加，可回工程列表查看') : null,
                      ),
                      ...scanMods.map((mod) => h(
                        'div', { key: mod.dir, className: 'mvr-card' },
                        h('div', { className: 'mvr-card-head' },
                          h('label', { className: 'mvr-check' },
                            h('input', {
                              type: 'checkbox', checked: checkedSet.has(mod.dir),
                              onChange: () => toggleCheck(mod.dir),
                            }),
                            h('span', { className: 'mvr-name' }, mod.artifactId)),
                          h('span', { className: 'mvr-meta' }, `${mod.packaging} · ${mod.goal} · 端口 ${mod.port}`),
                          h('span', { className: 'mvr-meta mvr-spacer' }, mod.dir),
                        ),
                      )),
                    ],
              )
            : null,
        )
      }

      // ---- 工程模块视图 ----
      const runnable = modules.filter((m) => !['starting', 'stopping'].includes(m.instance?.status ?? 'idle'))
      const startable = runnable.filter((m) => ['idle', 'stopped', 'exited', 'failed'].includes(m.instance?.status ?? 'idle') && m.portHolder === null && m.orphan === null)
      const stoppable = runnable.filter((m) => ['running', 'starting'].includes(m.instance?.status ?? 'idle'))
      const batchBusy = pendingAction !== null
      const batch = async (action) => {
        const targets = action === 'start' ? startable : stoppable
        for (const m of targets) {
          // 逐个提交：启动错峰 500ms（避免并行抢 CPU/内存）；构建互斥由后端拒绝兜底
          onAction(action, { module: m.artifactId })
          await new Promise((r) => setTimeout(r, 500))
        }
      }
      return h(
        'div', { className: 'mvr-root mvr-page' },
        h('style', null, CSS),
        h(
          'div', { className: 'mvr-bar' },
          h(Dot, { tone: modules.some((m) => m.instance?.status === 'running') ? 'ok' : 'idle' }),
          h('button', { className: 'mvr-bar-button', onClick: () => setView({ kind: 'projects' }) }, '← 工程列表'),
          h('span', { className: 'mvr-name' }, view.dir.split(/[\\/]/).pop()),
          h('span', { className: 'mvr-meta' }, view.dir),
          h('span', { className: 'mvr-spacer' }),
          startable.length > 0 ? h('button', { className: 'mvr-bar-button', onClick: () => batch('start'), disabled: batchBusy }, `▶ 全部启动(${startable.length})`) : null,
          stoppable.length > 0 ? h('button', { className: 'mvr-bar-button', onClick: () => batch('stop'), disabled: batchBusy }, `■ 全部停止(${stoppable.length})`) : null,
        ),
        scanError !== null ? h('div', { className: 'mvr-error-text' }, scanError) : null,
        h(
          'div', { className: 'mvr-cards' },
          scanning ? h('div', { className: 'mvr-empty' }, '扫描中…') : null,
          modules.map((mod) => h('div', { key: mod.artifactId },
            h(ModuleCard, { mod, onAction, buildBefore: buildBeforeMap[mod.artifactId] === true, onToggleBuildBefore: (id) => {
              setBuildBeforeMap((prev) => {
                const next = { ...prev, [id]: !prev[id] }
                try { window.localStorage.setItem('mvr.buildBefore', JSON.stringify(next)) } catch { /* 忽略 */ }
                return next
              })
            }, pendingAction }),
            logModule === mod.dir ? h(LogView, { module: mod.dir, logClearedAt: projectDetailCache[mod.dir]?.logClearedAt }) : null,
          )),
          modules.length === 0 && loaded && !scanning ? h('div', { className: 'mvr-empty' }, '该目录下未发现可运行模块') : null,
        ),
      )
    }

    function pathEquals(a, b) {
      return String(a ?? '').toLowerCase().replace(/[\\/]+$/, '') === String(b ?? '').toLowerCase().replace(/[\\/]+$/, '')
    }

    const PANEL_ID = 'maven-runner'
    // uiWorkspace（原生目录选择服务）为可选：注入缺失时 PickRow 自动回落手输路径
    let uiWorkspaceRef = null
    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        uiWorkspaceRef = ctx.uiWorkspace ?? null
        // 1) 会话头部 View 标签页：直接复用侧栏同款页面组件（双手风琴+树形展开+设置，
        //    同一份数据同一套交互，两个入口体验一致）。
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: PANEL_ID,
          order: 90,
          label: 'Maven 运行',
        }, StandalonePage))
        // 2) 全局侧栏入口（左侧栏图标，与「插件」「自动化任务」同级）：
        //    sidebar.panellist 注册图标；main 槽位以同 id 注册整页（独立主区，不绑定会话）。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 60,
          label: 'Maven 运行',
        }, PanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, StandalonePage))
      },
    }
  },
})
