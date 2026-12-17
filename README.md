# Maven 运行器（@local/maven-runner）v1.0

仿 IDEA 的 Maven 运行体验，为 DeepSeek Harness (DSH) 提供本机 Maven 工程的扫描、构建、启动、热部署与实时日志管理。AI 工具与 Web 面板双入口共用同一运行时。

![icon](icon.svg)

## 功能总览

- **工程扫描**：递归扫描工作区全部 `pom.xml`（可运行模块识别、端口/上下文路径解析、profile 插件覆盖、mtime 增量 + 磁盘快照 + 后台校准，面板零等待渲染）。
- **一次性构建**：对聚合根或任意模块执行（默认 `clean install`），后台异步 + 实时日志；构建参数白名单净化，禁 shell 元字符。
- **启动/停止/重启**：`tomcat7:run` 等 server 类运行；端口占用预检（一键杀死带二次确认）、孤儿进程识别与接管、健康检查退避、启动进度条。
- **热部署（JRebel）**：自动探测 IDEA 插件目录的 agent（Roaming+Local 双搜），启动时经 `MAVEN_OPTS` 注入 `-agentpath`；自动为缺 rebel.xml 的模块生成映射文件；license 与 IDEA 共用。
- **按工程记忆 Maven 环境**：启动/构建时沿模块目录向上找最近的 `.idea/workspace.xml`，自动对齐 IDEA 的本地仓库与 settings 配置（不同工程各自覆盖互不影响，如西宁 zwfw 用 `d:\repository1`、综管用 `D:\repository2`）。
- **实时日志**：stdout/stderr 分通道行解码（Windows GB18030，中文跨 chunk 安全）、[ERROR] 高亮、内存环形缓冲 + 落盘备份、过滤/自动滚动/失败详情展开（编译期 [ERROR] 与运行期 Caused by 双覆盖）。
- **面板**：全局侧栏入口 + 会话 View 标签页双入口渲染同一页面；已扫描工程列表（运行状态摘要、按最近使用排序）+ 树形就地展开模块操作 + 原生文件夹对话框扫描添加（勾选添加、按扫描根归组）+ 设置页（全部配置可视化，configEditor 持久化）。
- **AI 工具**：`maven_scan/build/start/stop/status/logs` 六个工具，扫描根自动跟随调用者会话的工作目录。

## 安装

把本目录放到 DSH 插件目录（如 `<工作区>/.dsh-plugins/maven-runner`），在 DSH 插件管理里启用 `@local/maven-runner` 即可。

## 配置

面板右上「⚙ 设置」可视化编辑（保存即持久化到 DSH profile），或直接改 profile 的 `cordis.patch.yml`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `F:\岳阳\综管` | 扫描的 Maven 工程根目录（AI 工具调用时自动跟随会话工作目录） |
| `mvnPath` | 自动探测 | mvn 可执行文件路径 |
| `settingsFile` | `D:\eclipse4.15\env\maven\conf\settings.xml` | Maven settings 文件（自动附加 `-s`） |
| `localRepository` | `D:\repository2` | 本地仓库（自动附加 `-Dmaven.repo.local`，与 IDEA 逐工程对齐优先） |
| `hotDeploy` | `true` | 热部署（JRebel）开关 |
| `jrebelAgentPath` | 自动探测 | jrebel64.dll 路径（IDEA 插件目录 Roaming+Local 双搜） |
| `extraArgs` | `''` | 额外启动参数 |
| `buildArgs` | `clean install` | 默认构建参数 |
| `buildBeforeStart` | `false` | 启动前先构建 |
| `logBufferLines` 等 | 见设置页 | 日志缓冲/健康检查间隔/超时/扫描深度 |

## 结构

```
index.js          Host 装配（scanner + runner + tools + api）
client.js         面板（侧栏入口 + 会话 View 标签页，同一页面组件）
lib/scanner.js    工程扫描（窄解析 + 缓存/快照/后台校准）
lib/runner.js     运行时核心（实例状态机/启停/日志/热部署/按工程记忆）
lib/tools.js      AI 工具定义
lib/api.js        面板 HTTP API（CSRF 同源校验）
tests/            单元测试（24 用例：解析/状态机/参数净化/缓存）
docs/DETAIL.md    详细设计与真机验收记录
```

## 使用要点

- 面板右上「+ 选择目录」弹系统原生对话框，任意目录可扫；扫完勾选模块「➕ 添加选中的 N 个工程」（按扫描根归组），即出现在首页工程列表。
- 首页双手风琴：**▶ 正在运行**（有运行中/启动中模块的工程）+ **📂 已添加**（全部工程）；点工程条目就地展开模块树，启动/停止/构建/日志都在行内。
- 端口被占/上次残留的模块行会显示占用详情与「一键杀死」「接管并停止」按钮（均有确认条防误杀）。
- 改 Java 代码后热替换：热部署开启时无需重启服务（JRebel 监听 target/classes），需先编译（IDEA 自动编译或面板构建 compile）。

## 版本

- **1.0.0**：首个完整版本（扫描/构建/启停/热部署/日志/面板/AI 工具/设置页全部落地，真机验收记录见 docs/DETAIL.md）。

## 已知限制

- pom 为窄解析（不含 dependencyManagement 深层语义），`-pl/-am` 组合参数需手输。
- 构建参数禁 shell 元字符；复杂参数请直接在终端执行。
- Maven 子进程独立于 DSH 存活（设计如此）：DSH 重启后通过孤儿识别展示并可一键接管回收。
- 修改插件源码后需重新启用插件才会生效。
