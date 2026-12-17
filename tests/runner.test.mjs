/** runner 单元测试：行解码、构建参数净化、实例状态机（用假 mvn 脚本，不依赖真实 Maven）。 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sanitizeArgs, createLineDecoder, createRunner, validateSettingsInput, composeMavenLocationArgs } from '../lib/runner.js'
import { createScanner } from '../lib/scanner.js'

// ---------------------------------------------------------------------------
// createLineDecoder（修 D2：分通道、中文跨 chunk、\r\n）
// ---------------------------------------------------------------------------

function chunked(buf, sizes) {
  const out = []
  let start = 0
  for (const n of sizes) {
    out.push(buf.subarray(start, start + n))
    start += n
  }
  return out
}

test('行解码: \\r\\n 与多行', () => {
  const lines = []
  const d = createLineDecoder('utf-8', (l) => lines.push(l))
  d(Buffer.from('aaa\r\nbbb\nccc'))
  assert.deepEqual(lines, ['aaa', 'bbb'])
})

test('行解码: 中文跨 chunk 不乱码（三字节汉字被拆断）', () => {
  const lines = []
  const d = createLineDecoder('utf-8', (l) => lines.push(l))
  const buf = Buffer.from('构建成功\n启动中\n', 'utf8') // 13 + 10 = 23 字节
  for (const piece of chunked(buf, [2, 5, 3, 1, 4, 8])) d(piece) // 总和必须 = 23
  assert.deepEqual(lines, ['构建成功', '启动中'])
})

test('行解码: GB18030（Windows 控制台）', () => {
  const lines = []
  const d = createLineDecoder('gb18030', (l) => lines.push(l))
  d(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])) // "中文\n" in GBK
  assert.equal(lines[0], '中文')
})

test('行解码: 两个实例互不干扰（修 D2 回归）', () => {
  const a = []
  const b = []
  const da = createLineDecoder('utf-8', (l) => a.push(l))
  const db = createLineDecoder('utf-8', (l) => b.push(l))
  da(Buffer.from('stdout-1\n'))
  db(Buffer.from('stderr-1\n'))
  da(Buffer.from('stdout-2\n'))
  assert.deepEqual(a, ['stdout-1', 'stdout-2'])
  assert.deepEqual(b, ['stderr-1'])
})

// ---------------------------------------------------------------------------
// sanitizeArgs（安全红线）
// ---------------------------------------------------------------------------

test('sanitizeArgs: 合法参数', () => {
  assert.deepEqual(sanitizeArgs('clean install', ''), { ok: true, text: 'clean install' })
  assert.deepEqual(sanitizeArgs('  install -DskipTests -pl web  ', ''), { ok: true, text: 'install -DskipTests -pl web' })
  assert.deepEqual(sanitizeArgs(undefined, 'clean package'), { ok: true, text: 'clean package' })
})

test('sanitizeArgs: 拒绝 shell 元字符与空参数', () => {
  for (const bad of ['clean & del /q x', 'a | b', 'a > b', 'a || b', 'del %PATH%', 'a; rm -rf', 'a"b', "a'b", 'a(b)', 'a!b']) {
    const r = sanitizeArgs(bad, '')
    assert.equal(r.ok, false, `应拒绝: ${bad}`)
  }
  assert.equal(sanitizeArgs('   ', '').ok, false)
})

// ---------------------------------------------------------------------------
// createRunner：真实进程（假 mvn.cmd）端到端
// ---------------------------------------------------------------------------

async function makeWorkspace(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mvr-run-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const fakeMvnDir = path.join(root, 'fake-mvn')
  await fsp.mkdir(fakeMvnDir, { recursive: true })
  // 假 mvn：把参数回显到 stdout；sleep 参数存在时先睡
  const fakeMvn = path.join(fakeMvnDir, 'mvn.cmd')
  await fsp.writeFile(fakeMvn, `@echo off
echo FAKE-MVN-ARGS:%*
if not "%MVR_SLEEP%"=="" ping -n %MVR_SLEEP% 127.0.0.1 >nul
if "%MVR_FAIL%"=="1" (
  echo [ERROR] simulated failure
  exit /b 1
)
exit /b 0
`, 'utf8')
  const pomText = `<?xml version="1.0"?>
<project><artifactId>demo-web</artifactId><packaging>war</packaging>
  <build><plugins>
    <plugin><groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId>
      <configuration><port>18099</port><path>/demo-web</path></configuration></plugin>
  </plugins></build>
</project>`
  await fsp.writeFile(path.join(root, 'pom.xml'), '<project><artifactId>agg</artifactId><packaging>pom</packaging></project>', 'utf8')
  await fsp.writeFile(path.join(root, 'demo-web-pom.xml'), pomText, 'utf8')
  // 目录名固定，但 dir 与 pom 同目录即可被扫描到
  const webDir = path.join(root, 'web')
  await fsp.mkdir(webDir, { recursive: true })
  await fsp.writeFile(path.join(webDir, 'pom.xml'), pomText, 'utf8')
  await fsp.rm(path.join(root, 'demo-web-pom.xml'))
  const issues = []
  const scanner = createScanner({ workspaceRoot: root, onIssue: (x) => issues.push(x) })
  await scanner.rescan()
  const runner = createRunner({
    config: { mvnPath: fakeMvn, healthIntervalMs: 500, startTimeoutMs: 20000, stopWaitMs: 8000, buildArgs: 'clean install' },
    scanner,
    onIssue: (x) => issues.push(x),
  })
  t.after(() => runner.dispose())
  return { root, runner, scanner, issues, fakeMvn, webDir }
}

test('runner: 根工程构建全链路（started→exited，日志含回显）', async (t) => {
  const { runner } = await makeWorkspace(t)
  const r = await runner.build({ module: 'root', args: 'clean install' })
  assert.equal(r.ok, true)
  assert.equal(r.code, 'build-started')
  // 轮询到终态（最多 10s）
  let final = null
  for (let i = 0; i < 40; i += 1) {
    await new Promise((res) => setTimeout(res, 250))
    const st = await runner.state()
    const b = st.builds?.[0]
    if (b !== undefined && (b.status === 'exited' || b.status === 'failed')) { final = b; break }
  }
  assert.notEqual(final, null, '构建应在超时前结束')
  assert.equal(final.status, 'exited')
  assert.equal(final.exitCode, 0)
  const logs = await runner.logs('root', 0, 50)
  assert.ok(logs.lines.some((l) => l.text.includes('FAKE-MVN-ARGS:-f')), '日志应含假 mvn 回显')
})

test('runner: 构建失败 → failed + failureReason + exit 1', async (t) => {
  const { runner } = await makeWorkspace(t)
  const env = process.env
  env.MVR_FAIL = '1'
  try {
    const r = await runner.build({ module: 'root', args: 'clean install' })
    assert.equal(r.ok, true)
    let final = null
    for (let i = 0; i < 40; i += 1) {
      await new Promise((res) => setTimeout(res, 250))
      const st = await runner.state()
      const b = st.builds?.[0]
      if (b !== undefined && (b.status === 'exited' || b.status === 'failed')) { final = b; break }
    }
    assert.notEqual(final, null)
    assert.equal(final.status, 'failed')
    assert.equal(final.exitCode, 1)
    assert.ok(final.failureReason?.includes('[ERROR]'))
  } finally {
    delete env.MVR_FAIL
  }
})

test('runner: sanitize 在 build 入口生效（bad-args）', async (t) => {
  const { runner } = await makeWorkspace(t)
  const r = await runner.build({ module: 'root', args: 'clean & whoami' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'bad-args')
})

// ---------------------------------------------------------------------------
// validateSettingsInput（设置页保存前置校验：白名单/钳位/未知字段拒绝）
// ---------------------------------------------------------------------------

test('设置校验: 合法补丁通过且值归一化', () => {
  const r = validateSettingsInput({
    workspaceRoot: 'F:\\proj',
    mvnPath: '  ',
    extraArgs: '-Dmaven.repo.local=D:\\repository2',
    buildArgs: 'clean install',
    buildBeforeStart: 'true',
    logBufferLines: '3000',
    healthIntervalMs: 1500,
  })
  assert.equal(r.ok, true)
  assert.equal(r.value.mvnPath, '')
  assert.equal(r.value.buildBeforeStart, true)
  assert.equal(r.value.logBufferLines, 3000)
  assert.equal(r.value.extraArgs, '-Dmaven.repo.local=D:\\repository2')
})

test('设置校验: 危险字符与越界数值被拒', () => {
  const bad = validateSettingsInput({ workspaceRoot: 'F:\\a"; rm -rf /' })
  assert.equal(bad.ok, false)
  const bad2 = validateSettingsInput({ extraArgs: 'a;b' })
  assert.equal(bad2.ok, false)
  const bad3 = validateSettingsInput({ logBufferLines: 10 })
  assert.equal(bad3.ok, false)
  const bad4 = validateSettingsInput({ maxScanDepth: 99 })
  assert.equal(bad4.ok, false)
  const empty = validateSettingsInput({})
  assert.equal(empty.ok, false)
})

// ---------------------------------------------------------------------------
// composeMavenLocationArgs（settings/仓库默认参数注入，用户显式指定时不重复）
// ---------------------------------------------------------------------------

test('定位参数: 默认注入 -s 与 -Dmaven.repo.local，含引号', () => {
  const text = composeMavenLocationArgs('', 'D:\\eclipse4.15\\env\\maven\\conf\\settings.xml', 'D:\\repository2')
  assert.equal(text, '-s "D:\\eclipse4.15\\env\\maven\\conf\\settings.xml" -Dmaven.repo.local="D:\\repository2"')
})

test('定位参数: 用户已带 -s / -Dmaven.repo.local 时不重复注入', () => {
  const a = composeMavenLocationArgs('-s D:\\my\\settings.xml', 'D:\\default\\settings.xml', 'D:\\repository2')
  assert.ok(!a.includes('default\\settings.xml'))
  assert.ok(a.includes('-s D:\\my\\settings.xml'))
  assert.ok(a.includes('-Dmaven.repo.local="D:\\repository2"'))
  const b = composeMavenLocationArgs('-Dmaven.repo.local=D:\\myrepo', 'D:\\default\\settings.xml', 'D:\\defaultRepo')
  assert.ok(!b.includes('defaultRepo'))
  assert.ok(b.includes('-s "D:\\default\\settings.xml"'))
  assert.ok(b.includes('-Dmaven.repo.local=D:\\myrepo'))
})

test('定位参数: 留空字段不注入；大小写不敏感识别用户参数', () => {
  assert.equal(composeMavenLocationArgs('', '', ''), '')
  const c = composeMavenLocationArgs('', null, 'D:\\repo')
  assert.equal(c, '-Dmaven.repo.local="D:\\repo"')
  const d = composeMavenLocationArgs('-DMAVEN.REPO.LOCAL=x', 's.xml', 'defaultRepo')
  assert.ok(!d.includes('defaultRepo'))
})

test('runner: 同一目标构建期间重复构建被拒', async (t) => {
  const { runner } = await makeWorkspace(t)
  process.env.MVR_SLEEP = '3'
  try {
    const r1 = await runner.build({ module: 'root', args: 'clean install' })
    assert.equal(r1.ok, true)
    const r2 = await runner.build({ module: 'root', args: 'clean install' })
    assert.equal(r2.ok, false)
    assert.equal(r2.code, 'build-in-progress')
    // 等构建结束后再清理，避免目录被锁（EBUSY）
    for (let i = 0; i < 40; i += 1) {
      await new Promise((res) => setTimeout(res, 250))
      const st = await runner.state()
      const b = st.builds?.[0]
      if (b !== undefined && (b.status === 'exited' || b.status === 'failed')) break
    }
  } finally {
    delete process.env.MVR_SLEEP
  }
})
