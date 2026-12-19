/**
 * lib/scanner.js — Maven 工程扫描（纯函数为主，不依赖运行时状态）。
 *
 * 能力：递归发现 pom.xml；窄解析 artifactId/packaging/properties；识别运行插件
 * （tomcat7 / jetty / spring-boot），覆盖顶层 <build><plugins> 与 <profiles> 内插件；
 * 解析端口与上下文路径并展开 ${...}；产物缓存按 pom mtime 失效。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'

// ---------------------------------------------------------------------------
// 常量与正则
// ---------------------------------------------------------------------------

const DEFAULT_MAX_DEPTH = 4

const SKIP_DIRS = new Set([
  'target', '.git', 'node_modules', '.knowledge', '.idea', '.vscode',
  '.dsh-plugins', '.svn', 'docs', 'db', '资源文件', 'tests',
])

/** 运行插件识别表：artifactId -> 类型与默认 goal/端口。 */
export const RUN_PLUGINS = {
  'tomcat7-maven-plugin': { type: 'tomcat7', goal: 'tomcat7:run', defaultPort: 8080 },
  'jetty-maven-plugin': { type: 'jetty', goal: 'jetty:run', defaultPort: 8080 },
  'spring-boot-maven-plugin': { type: 'spring-boot', goal: 'spring-boot:run', defaultPort: 8080 },
}

/** jar 模块只认 spring-boot；war 模块只认容器插件。 */
const PACKAGING_RULES = {
  jar: new Set(['spring-boot']),
  war: new Set(['tomcat7', 'jetty']),
}

// ---------------------------------------------------------------------------
// 窄解析工具
// ---------------------------------------------------------------------------

export function textBetween(text, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`)
  const m = re.exec(text)
  return m === null ? undefined : m[1].trim()
}

export function stripBlock(text, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g')
  return text.replace(re, '')
}

export function parseProperties(text) {
  const props = {}
  const block = textBetween(text, 'properties')
  if (block === undefined) return props
  const re = /<([A-Za-z0-9][A-Za-z0-9._-]*)>([\s\S]*?)<\/\1>/g
  for (const m of block.matchAll(re)) props[m[1]] = m[2].trim()
  return props
}

/** 收集一段文本内全部顶层 <plugin> 块（带其在原文中的位置）。 */
export function collectPluginBlocks(text) {
  const out = []
  const re = /<plugin(?:\s[^>]*)?>([\s\S]*?)<\/plugin>/g
  for (const m of text.matchAll(re)) out.push({ text: m[1], index: m.index })
  return out
}

/** 计算文本内全部 <pluginManagement> 区间。 */
function managementRanges(text) {
  const ranges = []
  const mgRe = /<pluginManagement(?:\s[^>]*)?>[\s\S]*?<\/pluginManagement>/g
  for (const m of text.matchAll(mgRe)) ranges.push([m.index, m.index + m[0].length])
  return ranges
}

/** 过滤掉落在 <pluginManagement> 区间内的插件块（management 仅声明版本，不构成运行目标）。 */
export function excludePluginManagement(text, blocks) {
  const ranges = managementRanges(text)
  const inManagement = (idx) => ranges.some(([a, b]) => idx >= a && idx < b)
  return blocks.filter((b) => !inManagement(b.index)).map((b) => b.text)
}

/** 展开 ${project.artifactId}、${project.build.finalName} 与 pom properties。 */
export function interpolate(value, artifactId, properties) {
  if (value === undefined) return undefined
  let out = value
  out = out.replace(/\$\{project\.artifactId\}/g, artifactId)
  out = out.replace(/\$\{project\.build\.finalName\}/g, artifactId)
  out = out.replace(/\$\{([A-Za-z0-9][A-Za-z0-9._-]*)\}/g, (m, key) =>
    (properties[key] === undefined ? m : properties[key]))
  return out
}

/** 从插件块 <configuration> 中读端口与上下文路径。 */
export function readPortAndPath(configText) {
  const portM = /<(?:port|httpPort)(?:\s[^>]*)?>(\d+)</.exec(configText)
  // 端口占位符形态（Epoint 工程常见）：systemProperties 里的 <server.port>${maven.tomcat.port}</server.port>
  const portPropM = portM === null
    ? /<server\.port(?:\s[^>]*)?>\$\{([^}]+)\}<\/server\.port>/.exec(configText)
    : null
  const pathM = /<(?:path|contextPath)(?:\s[^>]*)?>([\s\S]*?)<\/(?:path|contextPath)>/.exec(configText)
  return {
    port: portM === null ? undefined : Number(portM[1]),
    portProperty: portPropM === null ? undefined : portPropM[1],
    path: pathM === null ? undefined : pathM[1].trim(),
  }
}

/** 单个插件块 → 运行描述（不匹配返回 null）。 */
function matchRunPlugin(block, packaging, artifactId, properties) {
  const pluginArtifactId = textBetween(block, 'artifactId')
  const spec = RUN_PLUGINS[pluginArtifactId ?? '']
  if (spec === undefined) return null
  const allowed = PACKAGING_RULES[packaging]
  if (allowed === undefined || !allowed.has(spec.type)) return null
  const configText = textBetween(block, 'configuration') ?? ''
  const { port, portProperty, path: rawPath } = readPortAndPath(configText)
  // 端口占位符插值（父 pom 属性继承链在调用方已合并进 properties）
  let portResolved = port
  if (portResolved === undefined && portProperty !== undefined) {
    const val = properties[portProperty]
    if (val !== undefined && /^\d+$/.test(String(val))) portResolved = Number(val)
  }
  const expanded = interpolate(rawPath, artifactId, properties)
  const contextPath = (() => {
    if (expanded === undefined) return undefined
    const withSlash = expanded.startsWith('/') ? expanded : `/${expanded}`
    return withSlash.replace(/\/+$/, '') || '/'
  })()
  const port2 = portResolved ?? spec.defaultPort
  return {
    artifactId,
    packaging,
    type: spec.type,
    goal: spec.goal,
    port: port2,
    contextPath: contextPath ?? '',
    healthUrl: `http://127.0.0.1:${port2}${contextPath ?? ''}`,
  }
}

/**
 * 解析一个 pom.xml。
 * 返回 { module?, hints? }：module 为可运行模块描述（不可运行为 null），
 * hints 为非阻塞提示（如 profile 内插件命中）。
 */
export function parsePom(pomPath, pomText) {
  const hints = []
  // parent 块的完整内容（含 relativePath），供父 pom 继承解析定位父 pom 文件
  const parentBlock = textBetween(pomText, 'parent')
  const parentRef = parentBlock === undefined ? null : {
    relativePath: textBetween(parentBlock, 'relativePath') ?? '..',
    groupId: textBetween(parentBlock, 'groupId'),
    artifactId: textBetween(parentBlock, 'artifactId'),
    version: textBetween(parentBlock, 'version'),
  }
  const noParent = stripBlock(pomText, 'parent')
  const artifactId = textBetween(noParent, 'artifactId')
  if (artifactId === undefined) return { module: null, hints }
  const packaging = textBetween(noParent, 'packaging') ?? 'jar'
  if (packaging === 'pom') return { module: null, hints }
  const properties = parseProperties(pomText)
  // 顶层 <build> 必须先剥掉 <profiles> 再提取，否则 profile 内嵌的 <build> 会被误当顶层
  const noProfiles = stripBlock(pomText, 'profiles')
  const buildText = textBetween(noProfiles, 'build') ?? ''

  let candidate = null
  // 1) 顶层 <build><plugins>（优先；排除 <pluginManagement> 区间）
  for (const block of excludePluginManagement(buildText, collectPluginBlocks(buildText))) {
    const hit = matchRunPlugin(block, packaging, artifactId, properties)
    if (hit !== null) { candidate = { ...hit, scope: 'build' }; break }
  }
  // 2) <profiles> 内插件（补充识别，标 scope；同样排除 management 区间）
  if (candidate === null) {
    const profilesText = textBetween(pomText, 'profiles') ?? ''
    const profileRe = /<profile(?:\s[^>]*)?>([\s\S]*?)<\/profile>/g
    for (const pm of profilesText.matchAll(profileRe)) {
      const profileText = pm[1]
      const profileId = textBetween(profileText, 'id') ?? 'unknown'
      for (const block of excludePluginManagement(profileText, collectPluginBlocks(profileText))) {
        const hit = matchRunPlugin(block, packaging, artifactId, properties)
        if (hit !== null) {
          hints.push(`运行插件位于 profile「${profileId}」，默认 profile 下可能无法直接 ${hit.goal}`)
          candidate = { ...hit, scope: `profile:${profileId}` }
          break
        }
      }
      if (candidate !== null) break
    }
  }
  const module = candidate === null
    ? null
    : { ...candidate, dir: path.dirname(pomPath), pomPath }
  return { module, hints, parentRef }
}

// ---------------------------------------------------------------------------
// 目录遍历与缓存
// ---------------------------------------------------------------------------

export async function collectPomFiles(dir, maxDepth) {
  const out = []
  const walk = async (current, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch (error) {
      out.push({ error: `readdir failed: ${current}: ${String(error?.message ?? error)}` })
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(path.join(current, entry.name), depth + 1)
      } else if (entry.isFile() && entry.name === 'pom.xml') {
        out.push(path.join(current, entry.name))
      }
    }
  }
  await walk(dir, 0)
  return out
}

function moduleKey(dir) {
  return path.resolve(dir).toLowerCase()
}

/**
 * Scanner：持有缓存。rescan() 全量扫描；ensureFresh() 按 mtime 失效增量刷新。
 * 永远返回上次成功结果 + 本次 hints/errors（不因单文件失败丢整体）。
 */
export function createScanner({ workspaceRoot: initialRoot, maxScanDepth = DEFAULT_MAX_DEPTH, onIssue = () => {} }) {
  let workspaceRoot = initialRoot
  let lastWalkAt = 0 // 上次全目录遍历时间（节流计时，独立于 cache.at：目录未变也推进）
  let freshCheck = null // 后台新鲜度校准单飞（in-flight 去重）
  let cache = { at: 0, root: workspaceRoot, modules: [], allModules: [], mtimes: new Map(), hints: [], issues: [] }

  async function readPoms() {
    const found = await collectPomFiles(workspaceRoot, maxScanDepth)
    const poms = []
    const issues = []
    for (const item of found) {
      if (typeof item === 'string') poms.push(item)
      else issues.push(item.error)
    }
    for (const issue of issues) onIssue(issue)
    return poms
  }

  /** 解析 parent pom 的本地文件路径：优先 relativePath（相对模块 pom 目录），
   * 校验其 artifactId 与 parent 声明一致；不匹配/文件不存在返回 null。 */
  async function resolveParentPomPath(pomPath, parentRef, cache) {
    try {
      const candidate = path.resolve(path.dirname(pomPath), parentRef.relativePath ?? '..', 'pom.xml')
      const cached = cache.get(candidate)
      if (cached !== undefined && cached.text !== null && cached.text !== undefined) return candidate
      const text = await fsp.readFile(candidate, 'utf8')
      // 校验 parent pom 的 artifactId 与 parent 声明一致（避免碰巧存在的同名文件）
      const noParent = stripBlock(text, 'parent')
      const aid = textBetween(noParent, 'artifactId')
      if (aid !== parentRef.artifactId) return null
      return candidate
    } catch {
      return null
    }
  }

  async function parseAll(poms) {
    const modules = []
    const allModules = [] // 全部 pom（含不可运行模块，供构建目标解析）
    const hints = []
    const mtimes = new Map()
    const seen = new Set()
    const seenAll = new Set()
    // 父 pom 文本缓存：模块无运行插件时，需读其 parent pom 继承的 build/plugins
    // （益阳/父工程把 tomcat7 声明在父 pom 靠 Maven 继承，模块自身无插件声明）
    const parentTextCache = new Map() // pomPath -> { text, relativePath }
    for (const pomPath of poms) {
      let stat
      let text
      try {
        stat = await fsp.stat(pomPath)
        text = await fsp.readFile(pomPath, 'utf8')
      } catch (error) {
        onIssue(`read pom failed: ${pomPath}: ${String(error?.message ?? error)}`)
        continue
      }
      mtimes.set(pomPath, stat.mtimeMs)
      try {
        const { module, hints: hs, parentRef } = parsePom(pomPath, text)
        const moduleProps = parseProperties(text)
        const noParent = stripBlock(text, 'parent')
        const artifactId = textBetween(noParent, 'artifactId')
        const packaging = textBetween(noParent, 'packaging') ?? 'jar'
        const dir = path.dirname(pomPath)
        const keyAll = moduleKey(dir)
        if (artifactId !== undefined && !seenAll.has(keyAll)) {
          seenAll.add(keyAll)
          allModules.push({ artifactId, packaging, dir, pomPath, runnable: module !== null })
        }
        let effectiveModule = module
        // 模块自身无运行插件但 packaging 匹配可运行类型时，读 parent pom 的 build/plugins
        // 继承判定（parent 的 relativePath 与 artifactId 共同定位父 pom 文件）。
        if (effectiveModule === null && parentRef !== null && (packaging === 'war' || packaging === 'jar')) {
          const parentPath = await resolveParentPomPath(pomPath, parentRef, parentTextCache)
          if (parentPath !== null) {
            let parentPomText = parentTextCache.get(parentPath)?.text
            if (parentPomText === undefined) {
              try { parentPomText = await fsp.readFile(parentPath, 'utf8') } catch { parentPomText = null }
              parentTextCache.set(parentPath, { text: parentPomText })
            }
            if (parentPomText !== null) {
              // 父 pom 多为 packaging=pom 聚合包（parsePom 会拒绝），此处直接解析其
              // build/plugins 与 properties 继承运行插件（goal/端口沿用父配置）。
              const noProfilesParent = stripBlock(parentPomText, 'profiles')
              const parentBuild = textBetween(noProfilesParent, 'build') ?? ''
              const parentProps = parseProperties(parentPomText)
              const mergedProps = { ...parentProps, ...moduleProps }
              for (const block of excludePluginManagement(parentBuild, collectPluginBlocks(parentBuild))) {
                const hit = matchRunPlugin(block, packaging, artifactId, mergedProps)
                if (hit !== null) {
                  effectiveModule = { ...hit, dir, pomPath, scope: 'build（继承自父 pom）' }
                  break
                }
              }
            }
          }
        }
        if (effectiveModule !== null) {
          const key = moduleKey(effectiveModule.dir)
          if (!seen.has(key)) { seen.add(key); modules.push(effectiveModule) }
        }
        hints.push(...hs)
      } catch (error) {
        onIssue(`parse pom failed: ${pomPath}: ${String(error?.message ?? error)}`)
      }
    }
    modules.sort((a, b) => a.artifactId.localeCompare(b.artifactId))
    allModules.sort((a, b) => a.artifactId.localeCompare(b.artifactId))
    return { modules, allModules, hints, mtimes }
  }

  // 持久化快照（DSH 重启后首开也秒出模块清单；后台异步校准新鲜度）。
  // 存 <workspaceRoot>/target/maven-runner-logs/scan-cache.json（target 下天然脏区，clean 即清）。
  function cacheFile() {
    return path.join(workspaceRoot, 'target', 'maven-runner-logs', 'scan-cache.json')
  }

  function serializeCache() {
    return JSON.stringify({
      root: cache.root,
      at: cache.at,
      modules: cache.modules,
      allModules: cache.allModules,
      hints: cache.hints,
      mtimes: Object.fromEntries(cache.mtimes),
      throttledAt: lastWalkAt,
    })
  }

  async function loadCachedSnapshot() {
    try {
      const text = await fsp.readFile(cacheFile(), 'utf8')
      const data = JSON.parse(text)
      if (data.root !== workspaceRoot || typeof data.at !== 'number') return false
      const mtimes = new Map(Object.entries(data.mtimes ?? {}))
      if (mtimes.size === 0) return false
      cache = {
        at: data.at,
        root: data.root,
        modules: data.modules ?? [],
        allModules: data.allModules ?? [],
        hints: data.hints ?? [],
        mtimes,
        issues: [],
        restored: true, // 标记：来自磁盘快照，后台会异步校准
      }
      lastWalkAt = typeof data.throttledAt === 'number' ? data.throttledAt : 0
      onIssue(`已从缓存恢复 ${cache.modules.length} 个可运行模块（后台将校准新鲜度）`)
      return true
    } catch {
      return false // 首次运行或缓存损坏：走正常扫描
    }
  }

  function saveCachedSnapshot() {
    const file = cacheFile()
    fsp.mkdir(path.dirname(file), { recursive: true })
      .then(() => fsp.writeFile(file, serializeCache(), 'utf8'))
      .catch((error) => onIssue(`扫描缓存写盘失败（忽略）：${String(error?.message ?? error)}`))
  }

  return {
    get snapshot() { return cache },
    async rescan() {
      const poms = await readPoms()
      const { modules, allModules, hints, mtimes } = await parseAll(poms)
      cache = { at: Date.now(), root: workspaceRoot, modules, allModules, mtimes, hints, issues: [] }
      lastWalkAt = cache.at
      saveCachedSnapshot()
      return cache
    },
    /** 换根重扫（设置页修改 workspaceRoot 后）：后续 ensureFresh 也以新根为准。 */
    async rescanAt(nextRoot) {
      const root = String(nextRoot ?? '').trim()
      if (root === '' || root === workspaceRoot) return this.rescan()
      workspaceRoot = root
      cache = { at: 0, root, modules: [], allModules: [], mtimes: new Map(), hints: [], issues: [] }
      lastWalkAt = 0
      // 换根后尝试读新根的持久化缓存；没有则全量扫
      if (!(await loadCachedSnapshot())) return this.rescan()
      void this.ensureFresh().catch(() => {}) // 后台校准
      return cache
    },
    /** 缓存为空时先试磁盘快照（秒回）；节流期内直接返回内存缓存。
     * 节流窗过后的目录遍历**永不阻塞调用方**：立即返回当前缓存，遍历在后台单飞执行
     * （in-flight 去重，多次轮询共享同一次遍历），完成后更新缓存与快照，下次轮询自然生效。
     * 全目录遍历在大工程上需数秒，绝不能放进 /state 的同步路径。手动 rescan 仍为同步全量。 */
    async ensureFresh() {
      if (cache.at === 0 || cache.modules.length === 0) {
        if (cache.restored !== true && (await loadCachedSnapshot())) {
          this.kickFreshnessCheck()
          return cache
        }
        return this.rescan()
      }
      if (Date.now() - lastWalkAt < 5000) return cache
      this.kickFreshnessCheck()
      return cache
    },

    /** 后台新鲜度校准（单飞）：同一时刻最多一次目录遍历；完成后更新缓存/快照。
     * 完成后把 lastWalkAt 推进到遍历开始时刻，下次节流窗从那时起算。 */
    kickFreshnessCheck() {
      if (freshCheck !== null) return freshCheck // in-flight 去重
      lastWalkAt = Date.now()
      freshCheck = (async () => {
        try {
          const poms = await readPoms()
          let changed = poms.length !== cache.mtimes.size
          if (!changed) {
            for (const pomPath of poms) {
              try {
                const stat = await fsp.stat(pomPath)
                if (stat.mtimeMs !== cache.mtimes.get(pomPath)) { changed = true; break }
              } catch (error) {
                onIssue(`stat pom failed: ${pomPath}: ${String(error?.message ?? error)}`)
                changed = true
                break
              }
            }
          }
          if (changed) {
            await this.rescan()
          } else {
            saveCachedSnapshot() // 目录没变也刷盘（更新节流时间戳）
          }
        } catch (error) {
          onIssue(`新鲜度校准失败（下次轮询重试）：${String(error?.message ?? error)}`)
        } finally {
          freshCheck = null
        }
      })()
      return freshCheck
    },
  }
}
