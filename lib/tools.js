/**
 * lib/tools.js — AI 工具定义（薄壳，全部调用 runner，不维护第二套逻辑）。
 */
const OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const MODULE_PARAM = {
  type: 'string',
  description: '模块 artifactId 或模块目录路径（来自 maven_scan / maven_status）；构建时可传 root 表示聚合根工程，可运行模块列表见 maven_scan',
}

export function createToolDefinitions(runner, { workingDirResolver } = {}) {
  /**
   * 解析调用者会话的工作目录并切换扫描根。
   * 返回 { switched: boolean, root: string|null, note?: string }；无 resolver（面板场景/服务缺失）时不动根。
   */
  const switchToCallerRoot = async (exec) => {
    if (workingDirResolver === undefined || exec?.agent === undefined) {
      return { switched: false, root: null }
    }
    const dir = await workingDirResolver(exec.agent)
    if (dir === null || dir === undefined || dir === '') {
      return { switched: false, root: null, note: '无法解析当前会话的工作目录' }
    }
    const state = await runner.rescanRoot(dir)
    return { switched: true, root: state.root }
  }
  return [
    {
      name: 'maven_scan',
      description:
        '扫描 Maven 工作区，列出全部模块（war/jar 及其运行插件类型、端口、上下文路径、是否可运行）。'
        + '扫描根自动使用当前会话的工作目录；启动任何模块前先调用本工具了解可选项；'
        + '存在多个可运行模块时，必须把清单展示给用户由用户选择，不要擅自猜测。返回 JSON 字符串。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: OUTPUT,
      async execute(args, exec) {
        const sw = await switchToCallerRoot(exec)
        const result = await runner.scan()
        return JSON.stringify({ ...result, ...sw })
      },
      presentCall: () => ({ card: 'generic', title: 'Maven 运行器 · 扫描工程', kind: 'read', rawInput: {} }),
    },
    {
      name: 'maven_start',
      description:
        '启动一个 Maven 可运行模块（后台执行，如 tomcat7:run）。参数 module 为模块 artifactId 或目录（来自 maven_scan）。'
        + '启动前自动做端口占用预检：端口被占且未传 force=true 时返回占用进程的 PID 与进程名（疑似上次残留的孤儿进程会单独标注，可直接用 maven_stop 回收），'
        + '此时必须先向用户展示并征得明确同意，再带 force=true 重试（会强杀占用进程）。'
        + '可选 buildFirst=true 先执行构建、成功后自动启动。启动成功后用 maven_status 轮询健康检查结果与访问地址。',
      parameters: {
        type: 'object',
        properties: {
          module: MODULE_PARAM,
          force: { type: 'boolean', description: '端口被占用时是否强杀占用进程后启动。仅在用户明确同意后传 true。' },
          buildFirst: { type: 'boolean', description: '启动前先执行构建（默认构建参数 clean install），构建成功才启动。' },
        },
        required: ['module'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(args, exec) {
        const sw = await switchToCallerRoot(exec)
        const mod = await runner.findModule(args.module)
        if (mod === null) {
          return JSON.stringify({ ok: false, code: 'module-not-found', module: args.module, hint: '请先调用 maven_scan 获取可运行模块清单', scanRoot: sw.root })
        }
        return JSON.stringify(await runner.start(mod, { force: args.force === true, buildFirst: args.buildFirst === true }))
      },
      presentCall: (args) => ({ card: 'generic', title: 'Maven 运行器 · 启动模块', kind: 'other', rawInput: args }),
    },
    {
      name: 'maven_stop',
      description:
        '停止一个 Maven 可运行模块（按进程树停止，不留孤儿进程）。参数 module 为模块 artifactId 或目录。'
        + '对疑似上次残留的孤儿进程（命令行含本模块 pom）直接回收；端口被无关进程占用时返回占用详情，'
        + '必须先向用户展示并征得明确同意，再带 force=true 强杀。返回 portReleased 表示端口已确认释放。',
      parameters: {
        type: 'object',
        properties: {
          module: MODULE_PARAM,
          force: { type: 'boolean', description: '端口被无关进程占用时是否强杀。仅在用户明确同意后传 true。' },
        },
        required: ['module'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(args) {
        const mod = await runner.findModule(args.module)
        if (mod === null) return JSON.stringify({ ok: false, code: 'module-not-found', module: args.module })
        return JSON.stringify(await runner.stop(mod, { force: args.force === true }))
      },
      presentCall: (args) => ({ card: 'generic', title: 'Maven 运行器 · 停止模块', kind: 'other', rawInput: args }),
    },
    {
      name: 'maven_status',
      description:
        '查询 Maven 模块运行状态：状态（starting/running/stopping/stopped/exited/failed）、pid、访问地址、健康检查、'
        + '退出码、失败原因、端口占用、孤儿进程、进行中的构建任务。省略 module 返回全部；启动/构建后建议轮询本工具等待就绪。',
      parameters: {
        type: 'object',
        properties: {
          module: { type: 'string', description: '模块 artifactId 或目录；省略则返回全部模块状态与构建任务' },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(args, exec) {
        await switchToCallerRoot(exec)
        return JSON.stringify(await runner.status(args.module))
      },
      presentCall: (args) => ({ card: 'generic', title: 'Maven 运行器 · 状态', kind: 'read', rawInput: args }),
    },
    {
      name: 'maven_logs',
      description:
        '读取一个模块的最近日志（Maven 与应用的标准输出/错误，构建或运行通用；module=root 为聚合根构建日志）。'
        + 'lines 为返回最近行数（默认 50，最大 500）；日志中 [ERROR] / BUILD FAILURE 行表示错误，失败原因已汇总在 maven_status 的 failureReason。',
      parameters: {
        type: 'object',
        properties: {
          module: { type: 'string', description: '模块 artifactId 或目录；root 表示聚合根工程；省略等效 root' },
          lines: { type: 'number', description: '返回最近多少行日志，默认 50，最大 500' },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(args, exec) {
        await switchToCallerRoot(exec)
        const lines = Math.max(1, Math.min(500, Math.trunc(args.lines ?? 50)))
        return JSON.stringify(await runner.logs(args.module, undefined, lines))
      },
      presentCall: (args) => ({ card: 'generic', title: 'Maven 运行器 · 日志', kind: 'read', rawInput: args }),
    },
    {
      name: 'maven_build',
      description:
        '对一个模块或聚合根执行一次性 Maven 构建（后台执行）。module 省略或为 root 时构建聚合根工程（推荐：多模块项目先构建根工程，'
        + '把 api/impl 等兄弟模块 install 进本地仓库）；module 也可指定任意模块目录。args 默认 clean install（如 install -DskipTests）。'
        + '异步语义：立即返回 buildId，用 maven_status module=<名> 或 maven_logs 轮询进度与结果；构建期间同目录 start 被拒绝。',
      parameters: {
        type: 'object',
        properties: {
          module: { type: 'string', description: '模块 artifactId/目录；root 或省略 = 聚合根工程' },
          args: { type: 'string', description: '构建参数，默认 clean install；禁止 shell 元字符' },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(args, exec) {
        await switchToCallerRoot(exec)
        return JSON.stringify(await runner.build({ module: args.module, args: args.args }))
      },
      presentCall: (args) => ({ card: 'generic', title: 'Maven 运行器 · 执行构建', kind: 'other', rawInput: args }),
    },
  ]
}
