/** scanner 单元测试：窄解析、pluginManagement 排除、profile 识别、变量展开、mtime 缓存。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parsePom, parseProperties, interpolate, collectPluginBlocks,
  excludePluginManagement, createScanner,
} from '../lib/scanner.js'

async function tmpWorkspace() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mvr-scan-'))
  return root
}

async function writePom(root, rel, text) {
  const p = path.join(root, rel)
  await fsp.mkdir(path.dirname(p), { recursive: true })
  await fsp.writeFile(p, text, 'utf8')
  return p
}

const WAR_POM = `<?xml version="1.0"?>
<project>
  <artifactId>demo-web</artifactId>
  <packaging>war</packaging>
  <properties><file-encoding>UTF-8</file-encoding></properties>
  <build>
    <pluginManagement>
      <plugins>
        <plugin>
          <groupId>org.apache.tomcat.maven</groupId>
          <artifactId>tomcat7-maven-plugin</artifactId>
          <version>2.2</version>
          <configuration><port>9999</port></configuration>
        </plugin>
      </plugins>
    </pluginManagement>
    <plugins>
      <plugin>
        <groupId>org.apache.tomcat.maven</groupId>
        <artifactId>tomcat7-maven-plugin</artifactId>
        <configuration>
          <path>/\${project.artifactId}</path>
          <port>8099</port>
        </configuration>
      </plugin>
    </plugins>
  </build>
</project>`

test('parsePom: war+tomcat7 解析端口/上下文路径/变量展开', () => {
  const { module, hints } = parsePom('F:\\x\\demo-web\\pom.xml', WAR_POM)
  assert.notEqual(module, null)
  assert.equal(module.artifactId, 'demo-web')
  assert.equal(module.port, 8099)
  assert.equal(module.contextPath, '/demo-web')
  assert.equal(module.goal, 'tomcat7:run')
  assert.equal(module.healthUrl, 'http://127.0.0.1:8099/demo-web')
  assert.equal(module.scope, 'build')
  assert.equal(hints.length, 0)
})

test('parsePom: pluginManagement 内插件不构成运行目标', () => {
  const mgmtOnly = `<?xml version="1.0"?>
<project><artifactId>mgmt-only</artifactId><packaging>war</packaging>
  <build><pluginManagement><plugins>
    <plugin><groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId>
      <configuration><port>7000</port></configuration></plugin>
  </plugins></pluginManagement></build>
</project>`
  const { module } = parsePom('F:\\x\\mgmt-only\\pom.xml', mgmtOnly)
  assert.equal(module, null)
})

test('parsePom: profile 内插件命中并产出 hint', () => {
  const profilePom = `<?xml version="1.0"?>
<project><artifactId>prof-web</artifactId><packaging>war</packaging>
  <profiles>
    <profile><id>dev</id>
      <build><plugins>
        <plugin><groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId>
          <configuration><port>8071</port><path>/prof</path></configuration></plugin>
      </plugins></build>
    </profile>
  </profiles>
</project>`
  const { module, hints } = parsePom('F:\\x\\prof-web\\pom.xml', profilePom)
  assert.notEqual(module, null)
  assert.equal(module.port, 8071)
  assert.equal(module.scope, 'profile:dev')
  assert.equal(hints.length, 1)
  assert.ok(hints[0].includes('dev'))
})

test('parsePom: jar+spring-boot 可运行；war+spring-boot 拒绝', () => {
  const sbJar = `<?xml version="1.0"?>
<project><artifactId>sb-app</artifactId>
  <build><plugins>
    <plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin>
  </plugins></build>
</project>`
  const { module } = parsePom('F:\\x\\sb-app\\pom.xml', sbJar)
  assert.notEqual(module, null)
  assert.equal(module.type, 'spring-boot')
  assert.equal(module.goal, 'spring-boot:run')
  assert.equal(module.port, 8080)

  const sbWar = sbJar.replace('<artifactId>sb-app</artifactId>', '<artifactId>sb-war</artifactId><packaging>war</packaging>')
  const r2 = parsePom('F:\\x\\sb-war\\pom.xml', sbWar)
  assert.equal(r2.module, null)
})

test('parsePom: packaging=pom 的聚合根不是运行目标', () => {
  const root = `<?xml version="1.0"?><project><artifactId>agg</artifactId><packaging>pom</packaging></project>`
  const { module } = parsePom('F:\\x\\pom.xml', root)
  assert.equal(module, null)
})

test('interpolate: properties 与 project 变量', () => {
  const props = parseProperties('<properties><appPort>8081</appPort></properties>')
  assert.equal(interpolate('${appPort}', 'x', props), '8081')
  assert.equal(interpolate('${project.artifactId}', 'demo', {}), 'demo')
  assert.equal(interpolate('${unknown}', 'demo', {}), '${unknown}')
})

test('excludePluginManagement: 过滤 management 区间内的块', () => {
  const text = WAR_POM
  const blocks = collectPluginBlocks(text)
  assert.equal(blocks.length, 2)
  const kept = excludePluginManagement(text, blocks)
  assert.equal(kept.length, 1)
  assert.ok(kept[0].includes('<port>8099</port>'))
})

test('createScanner: 多模块扫描 + ensureFresh mtime 缓存', async () => {
  const root = await tmpWorkspace()
  try {
    await writePom(root, 'pom.xml', '<project><artifactId>agg</artifactId><packaging>pom</packaging><modules><module>web</module></modules></project>')
    await writePom(root, 'web/pom.xml', WAR_POM)
    await writePom(root, 'api/pom.xml', '<project><artifactId>demo-api</artifactId><packaging>jar</packaging></project>')
    await writePom(root, 'target/skip/pom.xml', WAR_POM) // SKIP_DIRS 应排除

    const issues = []
    const scanner = createScanner({ workspaceRoot: root, maxScanDepth: 4, onIssue: (t) => issues.push(t) })
    const s1 = await scanner.rescan()
    assert.equal(s1.modules.length, 1)
    assert.equal(s1.modules[0].artifactId, 'demo-web')
    assert.equal(s1.allModules.length, 3) // agg + web + api
    assert.ok(s1.allModules.some((m) => m.artifactId === 'demo-api' && m.runnable === false))

    // 未变更：ensureFresh 返回同一缓存对象（无重扫）
    const s2 = await scanner.ensureFresh()
    assert.equal(s2.at, s1.at)

    // 触碰 pom：mtime 变化 → 重扫。ensureFresh 立即返回缓存（遍历在后台单飞），
    // 轮询等待后台校准完成后拿到新数据
    const waitMs = Math.max(0, 5100 - (Date.now() - s1.at))
    await new Promise((r) => setTimeout(r, waitMs))
    await fsp.writeFile(path.join(root, 'web/pom.xml'), WAR_POM.replace('8099', '8098'), 'utf8')
    let s3 = await scanner.ensureFresh()
    for (let i = 0; i < 40 && s3.at === s1.at; i += 1) { // 后台校准单飞完成前轮询
      await new Promise((r) => setTimeout(r, 250))
      s3 = await scanner.ensureFresh()
    }
    assert.notEqual(s3.at, s1.at)
    assert.equal(s3.modules[0].port, 8098)
    assert.equal(issues.length, 0)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('createScanner: 扫描快照持久化，新实例秒恢复', async () => {
  const root = await tmpWorkspace()
  try {
    await writePom(root, 'pom.xml', '<project><artifactId>agg</artifactId><packaging>pom</packaging><modules><module>web</module></modules></project>')
    await writePom(root, 'web/pom.xml', WAR_POM)

    const issues = []
    const s1 = createScanner({ workspaceRoot: root, maxScanDepth: 4, onIssue: (t) => issues.push(t) })
    await s1.rescan()
    const cacheFile = path.join(root, 'target', 'maven-runner-logs', 'scan-cache.json')
    await new Promise((r) => setTimeout(r, 80)) // 写盘是异步 fire-and-forget
    const exists = await fsp.access(cacheFile).then(() => true, () => false)
    assert.equal(exists, true, '快照应写盘')

    // 新实例（模拟 DSH 重启）：ensureFresh 从磁盘秒回，不触发全量扫描
    const s2 = createScanner({ workspaceRoot: root, maxScanDepth: 4, onIssue: (t) => issues.push(t) })
    const snap = await s2.ensureFresh()
    assert.equal(snap.restored, true)
    assert.equal(snap.modules.length, 1)
    assert.equal(snap.modules[0].artifactId, 'demo-web')
    assert.ok(issues.some((t) => t.includes('已从缓存恢复')))

    // 换 pom 后 ensureFresh 走后台校准链路也能感知（立即返回，轮询等后台完成）
    const waitMs = Math.max(0, 5100 - (Date.now() - snap.at))
    await new Promise((r) => setTimeout(r, waitMs))
    await fsp.writeFile(path.join(root, 'web/pom.xml'), WAR_POM.replace('8099', '8098'), 'utf8')
    let s3 = await s2.ensureFresh()
    for (let i = 0; i < 40 && s3.modules[0].port !== 8098; i += 1) {
      await new Promise((r) => setTimeout(r, 250))
      s3 = await s2.ensureFresh()
    }
    assert.equal(s3.modules[0].port, 8098)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})
