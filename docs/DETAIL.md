# Maven 运行器（maven-runner）v1.0

仿照 IDEA 的 Maven 运行体验，为 DSH 提供本机 Maven 工程的构建与运行管理。AI 工具与 Web 面板共用同一套 Host 运行时（one operation, two callers）。

## 功能

- **工程扫描**：递归扫描 `workspaceRoot` 下全部 `pom.xml`（跳过 target/.git 等，深度可配，mtime 增量失效）。
  - **可运行模块**：`war` + tomcat7/jetty 插件、`jar` + spring-boot 插件；解析端口（`port`/`httpPort`）与上下文路径（`path`/`contextPath`），展开 `${project.artifactId}` 等 pom 属性；覆盖顶层 `<build><plugins>` 与 `<profiles>` 内插件（profile 命中会给出 hint），排除 `<pluginManagement>` 区间。
  - **全部模块**：api/impl 等不可运行模块同样登记，可作为构建目标（多模块 install 链的关键）。
- **一次性构建**（`maven_build` / 面板构建框）：对聚合根（module=root，推荐）或任意模块执行，默认 `clean install`，面板可按模块编辑（localStorage 持久化）。后台异步执行，立即返回 buildId；退出码 0 → 成功，非 0 → failed（`failureReason` 取 [ERROR]/BUILD FAILURE 首行）。构建参数白名单净化，禁止 shell 元字符。
- **启动/停止/重启**：`tomcat7:run` 等 server 类运行。
  - 启动命令经引号策略验证（cmd.exe /d /s /c + 外层引号包裹，spike 用例含空格路径、中文路径、-D 参数）。
  - 端口占用预检：返回占用 PID/进程名；占用者命令行含本模块 pom 路径时标记**疑似孤儿**（上次运行残留），可直接 `maven_stop` 接管回收；强杀（force）需用户明确同意。
  - 停止为确认式：进程树 taskkill + 轮询「进程退出 && 端口释放」，超时返回 `port-still-busy`。
- **健康检查**：探测 `http://127.0.0.1:<port><contextPath>`，任何 HTTP 响应即就绪；starting 期退避（1s→2s→3s→5s），启动超时（默认 10 分钟）标记 failed；running 失联连续 3 次标记异常。
- **日志**：stdout/stderr 分通道行解码（Windows 按 GB18030，中文跨 chunk 安全），`[ERROR]`/`BUILD FAILURE`/`Caused by:` 高亮并汇总为 failureReason；内存环形缓冲（默认 2000 行）+ 实时增量拉取（面板 1s）；同步落盘 `target/maven-runner-logs/<模块>.log`（构建为 `<模块>.build.log`），DSH 重启后仍可回看。
- **孤儿接管**：DSH 重启后旧 Maven 子进程仍在运行时，状态视图按「端口占用 + 命令行含模块 pom 路径」识别并展示，面板一键「接管并停止」/ `maven_stop` 回收。

## AI 工具

| 工具 | 说明 |
| --- | --- |
| `maven_scan` | 扫描并列出全部模块（可运行模块含端口/上下文路径/运行插件类型）。多个可运行模块时必须列给用户选择。 |
| `maven_build` | 一次性构建（module=root/省略为聚合根；args 默认 clean install）。异步：立即返回，用 maven_status/maven_logs 轮询。构建期间同模块 start 被拒绝。 |
| `maven_start` | 启动可运行模块；端口被占返回占用详情与建议（孤儿→maven_stop 接管；其他→征得同意后 force=true 强杀）。buildFirst=true 先构建后启动。 |
| `maven_stop` | 停止模块/回收孤儿（进程树），返回 portReleased。**安全守卫**：端口被无关进程占用时返回 `external-occupant` 拒绝强杀，须征得用户同意后带 force=true 才会执行。 |
| `maven_status` | 全部或指定模块状态（含 stopping/stopped/exited/failed、健康检查、失败原因、孤儿、进行中的构建）。 |
| `maven_logs` | 最近 N 行日志（默认 50，最大 500；module=root 为聚合根构建日志）。 |

## 面板

两个入口渲染**同一个页面组件**（StandalonePage：双手风琴 + 树形展开 + 设置页，同一份数据同一套交互）：

1. **全局侧栏图标**（左侧栏，与「插件」「自动化任务」同级，`sidebar.panellist` + `main` 槽位，id `maven-runner`）：独立主区页面。
2. **会话头部 View 标签页**（`conversation.view` 槽位，与「会话数据诊断」Tab 同机制）：会话内打开同一页面。

首页为**双手风琴 + 就地树形展开**——上组「▶ 正在运行」（有运行中/启动中模块的工程，绿点）+ 下组「📂 已添加」（全部工程），组可折叠；**点工程条目就地展开模块树**：「▶ 正在运行」组的树形**只展示运行相关模块行**（running/starting/端口占用/孤儿；全部未运行时显示一行提示，全部模块在「📂 已添加」组查看）；每模块一行：状态灯/artifactId/端口/状态 + 停止/构建/日志按钮，**running/starting 时显示打开地址**（running 用实例 URL，starting 用预期 healthUrl——http://127.0.0.1:port/contextPath），starting 另有进度条；模块数据零等待渲染（列表摘要先渲染再补全探测细节）+ 2s 静默刷新；每工程含「移除」（二次确认）；清单持久化按最近使用排序、失效目录自动清理、扫描错误上屏。右上「+ 选择目录」**直接弹系统原生文件夹对话框**：任意目录可扫；扫完进入**扫描结果页（纯发现页）**——模块勾选（按目录区分，同名不联动）+ 全选 + 「➕ 添加选中的 N 个工程」（按扫描根归组，记录勾选清单 `moduleDirs`，首页/视图只展示勾选模块）；添加成功自动返回列表；取消停留原页；原生服务缺失切手输后备。右上「⚙ 设置」打开设置页（热部署/Maven 环境/构建参数等全部配置）。

相关 API：`GET /pick-dir?dir=…`（列子目录+pom 标识）、`GET /scan-dir?dir=…`（独立扫描任意目录，含端口/孤儿探测，自动记入已扫描清单）、`GET /scanned-projects`（已扫描工程列表+各模块运行状态摘要）、`POST /action {action:'forget-project'|'add-project', dir, moduleDirs?, scanRoot?}`（移除/添加工程条目）。

- **交互反馈**：所有按钮点击后立即进入 pending 态（文案变为「启动中…/停止中…/构建中…」并锁定防重复点击）；后端拒绝时（端口占用、mvn 缺失等）内联显示「操作未执行：原因」；启动/构建提交成功自动展开该模块日志，进度实时可见。启动/构建会**清空上一轮日志**（新日志从头展示，不与旧日志混淆）。

- **日志视图**：过滤框（大小写不敏感）、自动滚动开关（用户上滚自动暂停）、out/err 分色、[ERROR] 行红字、上限 1500 行、1s 增量；连续失败 3 次降频 10s 并提示断连。

- **失败详情展开**：失败原因行可点击展开——自动检索日志尾部 500 行中的 `[ERROR]`/`Caused by`/`SEVERE`/`StackOverflow` 关键行（覆盖编译期与运行期两类失败形态），噪音行自动过滤。

## 设置页

面板顶栏有「运行 | 设置」切换。设置页可视化编辑全部运行配置，保存走 DSH `configEditor` 服务持久化到 profile 补丁层（普通字段触发插件自动重载生效），无 editor 时仅本次会话生效并明确提示。字段与校验：

| 字段 | 校验 | 说明 |
| --- | --- | --- |
| workspaceRoot | 必填；禁引号与 Windows 非法字符 | 面板的工程根目录（AI 工具调用时自动跟随调用者会话的工作目录，见「已知限制」） |
| mvnPath | 可空（自动探测）；同上字符白名单 | 留空时按 MAVEN_HOME→PATH 探测 |
| settingsFile | 可空；同上字符白名单 | **默认 `D:\eclipse4.15\env\maven\conf\settings.xml`**；启动/构建自动带 `-s "<路径>"` |
| localRepository | 可空；同上字符白名单 | **默认 `D:\repository2`**（与 IDEA 一致）；启动/构建自动带 `-Dmaven.repo.local="<路径>"` |
| extraArgs | 可空；构建参数白名单（禁 shell 元字符） | 额外参数；用户已显式带 `-s`/`-Dmaven.repo.local` 时对应默认值不重复注入，以用户参数为准 |
| buildArgs | 必填；同白名单 | 默认构建参数（同样自动带定位参数） |
| buildBeforeStart | 布尔 | 启动前先构建（全局默认，模块卡片可覆盖） |
| logBufferLines / healthIntervalMs / startTimeoutMs / stopWaitMs / maxScanDepth | 整数钳位 | 100~100000 / 500~60000 / 10000~3600000 / 2000~120000 / 1~10 |

API：`GET /api/maven-runner/settings` 读当前值（含 mvnResolved 解析结果）；`POST /action { action:'save-settings', settings }` 校验+热更+持久化，返回 `{ ok, applied, persisted }`。校验函数 `validateSettingsInput` 有单测覆盖（危险字符/越界/空补丁拒绝）。

## 配置（cordis.patch.yml 中本 bundle 行的 `config`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `F:\岳阳\综管` | 扫描的 Maven 工程根目录 |
| `mvnPath` | 自动探测 | mvn 可执行文件全路径（探测顺序：配置 → MAVEN_HOME/MVN_HOME/M2_HOME → PATH） |
| `settingsFile` | `D:\eclipse4.15\env\maven\conf\settings.xml` | Maven settings 文件；启动/构建自动附加 `-s "<路径>"` |
| `localRepository` | `D:\repository2` | 本地仓库（与 IDEA 对齐）；启动/构建自动附加 `-Dmaven.repo.local="<路径>"` |
| `extraArgs` | `''` | 额外参数（用户已带 `-s`/`-Dmaven.repo.local` 时对应默认值不重复注入） |
| `buildArgs` | `clean install` | 构建默认参数（面板可按模块覆盖） |
| `buildBeforeStart` | `false` | 启动 server 前先构建（面板可按模块勾选覆盖） |
| `hotDeploy` | `true` | 热部署（JRebel）：启动 server 时经 **MAVEN_OPTS 环境变量**注入 `-agentpath`（JRebel 是原生 dll，-javaagent 只支持 jar；mvn 命令行也不识别 JVM 参数）+ `-Drebel.base`（license 与 IDEA 共用）；扫描/启动时为缺 rebel.xml 的模块**自动生成**。改 Java 代码无需重启。 |
| `jrebelAgentPath` | 自动探测 | JRebel agent（jrebel64.dll）全路径；探测顺序：配置 → IDEA 插件目录（**Roaming** 与 Local 的 IntelliJIdea*/jr-ide-intellij/jrebel6/lib 双搜）→ JREBEL_HOME。探测失败则普通模式启动并在问题日志提示。 |
| （按工程记忆） | 自动 | **Maven 环境按模块目录记忆**：启动/构建时从模块目录向上逐级找最近的 `.idea/workspace.xml`，读其中的 localRepository/userSettingsFile 并附加（如西宁 epoint-web-zwfw/.idea 记 d:\repository1 则用 repository1）；无任何 .idea 记录回落全局默认。 |
| `logBufferLines` | `2000` | 每实例日志环形缓冲行数 |
| `healthIntervalMs` | `2000` | running 期健康探测间隔 |
| `startTimeoutMs` | `600000` | 启动就绪超时 |
| `stopWaitMs` | `15000` | 停止后等待端口释放上限 |
| `maxScanDepth` | `4` | 扫描目录深度上限 |

## 已知限制

- pom 为窄解析：不含 `<dependencyManagement>` 深层语义、`mvn -pl/-am` 组合参数未做建模（构建框可手输 `-pl` 相关参数，白名单允许 `-` 开头参数）。
- 构建参数禁止 shell 元字符（含分号）；需要复杂参数（引号包裹值等）时请使用 AI 工具 `maven_build` 同样受限，或直接在终端执行。
- 面板构建任务暂无「停止」按钮（API 未开放构建取消）；可请 AI 用 maven_stop 处理，或等待进程自然结束。
- Client locale 服务接口未在本环境验证，面板文案暂为简体中文常量（client.js `STRINGS`），未接 `ctx.locale`。
- DSH 或插件卸载/重载时**不会**杀死运行中的 Maven 子进程（设计如此）：重启后通过孤儿识别展示并可一键回收。
- 扫描结果**持久化**到 `<workspaceRoot>/target/maven-runner-logs/scan-cache.json`：DSH 重启后首次打开面板直接从磁盘快照秒回模块清单（标记 restored）。
- 已扫描清单的**清理判据只看目录是否存在**：工程根可以是没有根 pom.xml 的聚合父目录（模块在子级由递归扫描发现），不因「根下无 pom.xml」被误清。扫描根按组归档：一次扫描的多个模块归组到扫描根一个条目（`add-project` 支持 `scanRoot` + `moduleDirs` 勾选清单）。
- **Maven 环境按模块目录记忆（含向上查找）**：启动/构建时从模块目录向上逐级查最近的 `.idea/workspace.xml` 记忆（父子工程嵌套各自覆盖仓库/settings），命中即用；无任何记录回落全局默认。确定性预热：startServer 现场补读，build 走向上查找。
- 已扫描工程摘要（`scanned-projects`）**与工程视图同源**：含孤儿/端口占用探测（并行+缓存），摘要行与展开树状态一致，不再出现「摘要启动中、树里未运行」的矛盾。
- 已扫描清单的**清理判据只看目录是否存在**：工程根可以是没有根 pom.xml 的聚合父目录（模块在子级由递归扫描发现），不因「根下无 pom.xml」被误清。扫描根按组归档：一次扫描的多个模块归组到扫描根一个条目（`add-project` 支持 `scanRoot`）。
- **新鲜度校准永不阻塞接口**：节流窗（5s）过期后的目录遍历在**后台单飞**执行（in-flight 去重），`/state` 永远立即返回当前缓存；校准完成后更新缓存与快照，下一次轮询自然生效。pom 变更感知 = 节流窗 + 一次遍历时长（几秒），期间面板展示的是上次快照。手动「重新扫描」强制同步全量。
- **扫描根跟随会话**：AI 工具执行时按调用者会话的工作目录自动切换扫描根；面板仍使用配置的 `workspaceRoot`。
- `/state` 的端口探测**并行化 + netstat 共享缓存（3s）**：多模块的 netstat/tasklist 子进程探测（每次 100-300ms）并行执行并共用一次 netstat 输出，state 响应从 N×300ms 串行降到约一次探测时长。
- 与 `epoint_runner_prepare` 系列工具管理同端口时互斥使用，避免互相强杀。
- 日志落盘写在各模块 `target/` 下：执行 `clean` 会删除历史日志（内存缓冲不受影响）。
- **修改插件源码后必须重新安装（remove + install）才会生效**：link 安装不等于热加载，旧进程内运行的仍是旧代码。
- 面板写操作 CSRF 校验（本机开发面板策略）：Host 为回环时，拒绝携带 http(s) 跨站 Origin 的请求；放行无 Origin / Origin:null（file:// 桌面壳）/ 自定义协议 / 回环别名同端口。历史教训：严格全串比对与 host 比对都会误拒桌面壳的合法 POST（"origin rejected"），桌面端 Origin 形态不可预设。

## 版本记录

- **v1.0.0**：首个完整版本（扫描/构建/启停/热部署/日志/面板/AI 工具/设置页全部落地，真机验收记录见本文件）。GitHub: https://github.com/yy8553/maven-runner
- **v1.1.0**：运行插件继承识别——模块自身无运行插件时沿 parent 的 relativePath 定位父 pom，直接解析其 build/plugins 继承判定（parsePom 拒绝聚合包，此处绕过）；端口占位符支持（systemProperties 里 `${maven.tomcat.port}` 形式的 server.port 经 properties 插值解析）；修复继承分支 properties 未定义笔误。E2E：益阳 epoint-yyzwfw-parent 识别出 epoint-web-yyzwfw（war/tomcat7:run/8081，scope 标注「继承自父 pom」）。

## 真机验收记录（v1.0）（2026-12-14，岳阳综管工程）

| 场景 | 结果 |
| --- | --- |
| 根工程 `clean install` | ✅ BUILD SUCCESS，8 模块全部 SUCCESS，总耗时 41:18，构建状态机 exited/exit 0 |
| 模块级构建（web/zwdt-web） | ✅ 插件行为正确（后台执行、失败捕获、失败原因汇总） |
| 实时日志/游标/落盘 | ✅ 1s 增量无重无漏；`target/maven-runner-logs/*.build.log` 实时写入；clean 后自动重建 |
| 端口占用识别 | ✅ 正确报告外部占用者（IDEA 调试进程，含完整命令行） |
| 停止安全守卫 | ✅ 无关占用进程拒绝强杀（external-occupant），孤儿/force 路径见单测 |
| 启动→运行→停止全链 | ⚠️ 编译链已打通（补依赖后 clean compile exit 0）；tomcat7:run 起容器阶段因 Tomcat 注解扫描数百 jar StackOverflowError 退出，待用 jarsToSkip 跳扫参数自验（见下） |

**2026-12-15 阶段小结**：
- 补依赖后 `clean compile` **BUILD SUCCESS**（exit 0，2 分 22 秒，319 文件全过）——「程序包不存在」问题已由 pom 补回
  epoint-jxgl-basic-api / epoint-jxgl-common-utils（${epoint-jxgl-version}）与 epoint-zwdt-common-bizlogic（${epoint-zwdt-version}）解决；
- `tomcat7:run` 启动命令已带 `-s "D:\eclipse4.15\env\maven\conf\settings.xml" -Dmaven.repo.local="D:\repository2"`（与 IDEA 对齐），
  容器阶段失败：`Unable to complete the scan for annotations ... StackOverflowError`（tomcat7-maven-plugin 2.2 内嵌 Tomcat 对
  WEB-INF/lib 数百 jar 扫描爆栈，Maven JVM 默认栈不足）；
- 建议自验方案（任选其一）：
  1. 插件设置页「全局附加参数」加 `-Dtomcat.util.scan.StandardJarScanFilter.jarsToSkip=*`（跳过注解扫描）；
  2. web 模块 pom 的 tomcat7-maven-plugin <configuration> 加
     `<systemProperties><tomcat.util.scan.StandardJarScanFilter.jarsToSkip>*</tomcat.util.scan.StandardJarScanFilter.jarsToSkip></systemProperties>`；
  3. IDEA 曾跑通同名场景则对比其 Maven JVM 的 -Xss 参数。
- 8070 端口是用户 IDEA 正在调试的成都 zwdt-web（非残留），插件 external-occupant 守卫已正确拒绝强杀。

**启动链路被工程依赖声明阻塞（2026-12-15 定案，非插件缺陷）**：web 模块独立编译报
「程序包 com.epoint.jxgl.basic.audit.domain / okhttp3 不存在」。排查定案：
- 报错类（AuditProjectMonitor 系、AuditClientMessageListener）实际存在于
  `epoint-jxgl-basic-api:7.0.20180508`（10/11 个类）与 `epoint-zwdt-common-bizlogic:7.8.20200826`
  两 jar 中，且 C:\.m2 与 D:\repository2 的这两个 jar 字节一致（SHA1 核对）；
- 但 web 模块 POM 依赖图（`dependency:build-classpath` 480 条，两仓库各验证一次）中
  **不含任何 jxgl / bizlogic 构件**——业务 POM 未声明这些依赖；
- IDEA（D:\repository2 + 全局 settings.xml，配置见 .idea/workspace.xml）能编译，
  是因为其 Maven 导入模型（12-11 11:01，external_build_system 缓存）里仍含 jxgl 五件套，
  而 web pom 最后修改于 12-11 14:41——**IDEA 在用过期的依赖模型**（依赖曾被删除但未重新导入）；
- 另：编译期物理内存曾耗尽（15.7GB 余 0.5GB），javac 会产生假性「包不存在」错误，zwdt-web 曾 JVM OOM。
修复方向（业务工程侧）：在 web 模块 pom 显式补充 `epoint-zwdt-common-bizlogic`、`epoint-jxgl-basic-api`、
`epoint-jxgl-common-utils`、okhttp3 依赖；或在 IDEA 中 Maven Reload 后按新模型核对。插件侧无进一步动作。

**「POM is invalid → 传递依赖全丢」型编译失败（2026-12-19，益阳 yyzwfw）**：web 编译报
「com.epoint.yy.sms.service.ISmsSendService / cn.gov.hunan.zwfw.osp.sdk 不存在」但 jar 都在仓库。
排查定案：`-X` 下可见 `The POM for epoint-yyzwfw-action:9.4.2 is invalid: 'dependencies.dependency.systemPath'
must specify an absolute path but is ${project.basedir}/lib/...`——**Maven 要求 systemPath 绝对路径**，
相对路径使仓库 pom 被判 invalid → action/bizlogic 的传递依赖（含 api）整体从 classpath 丢失；
IDEA 编译不走 Maven model 严格校验所以不暴露。修复（业务工程侧）：把 action/bizlogic pom 的
systemPath 全部绝对化（F:/…/lib/…），重新 `mvn install` 刷新仓库 pom 后 web 编译 BUILD SUCCESS。
druid 的同款 invalid 警告无害（tools.jar systemPath，不影响编译链）。教训：凡「jar 在仓库但编译找不到」
先查 `-X` 里有没有 POM invalid 警告——systemPath 相对路径是 Epoint 工程高频坑。

**益阳启动链（2026-12-21 定案）**：yyzwfw / zwfwbase-web 两个工程启动失败的最终环境原因是
**Oscar 数据库不可达**（jdbc.properties：`jdbc:oscar://172.19.157.94:2003/osrdb` 与
`59.230.103.170:2003`，TcpTestSucceeded=False——政务内网/VPN 未连）。表现两种形态：
yyzwfw 是 Spring 定时任务 Bean 构造器连库快速失败（Connection timed out → context 启动失败）；
zwfwbase-web 是连接池初始化**长时间阻塞**（Tomcat connector 起了、HTTP 404、Spring init 无日志输出——
日志停在「1 Spring WebApplicationInitializers detected」）。插件侧已尽的三层修复（systemPath 绝对化、
rabbitmq 缺失类注释、jarsToSkip 注入）都有效：Tomcat/日志/热部署全部正常，唯数据库这坎需内网连通。
另：zwfwbase-web 是 **F:\益阳\epoint-zwfwbase-web 独立工程**（不在 yyzwfw-parent 下），orphanOf 按
pom 路径精确匹配不会与 yyzwfw-parent 下的同名模块混淆。数据库通后从面板点启动即可（jrebel + jarsToSkip
+ 仓库配置自动带上），健康地址为 `/epoint-zwfwbase-web/rest/`（父 pom `${maven.tomcat.path}/rest`）。
