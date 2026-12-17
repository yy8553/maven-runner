/**
 * M0 spike：验证 cmd.exe /d /s /c + windowsVerbatimArguments 的引号策略。
 *
 * L1（外层解析）：cmd /s /c 调 node 脚本，脚本回显 process.argv —— 验证最终 argv 无引号残留、无拆分错误。
 * L2（批处理层）：同一调用方式指向空格目录下的 mvn-sim.cmd（模拟 mvn.cmd），回显 %* —— 验证批处理层参数保真。
 * 通过标准：全部用例 argv/%* 与期望完全一致。
 */
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const HERE = path.dirname(url.fileURLToPath(import.meta.url))
const NODE = process.execPath
const DUMP = path.join(HERE, 'argv-dump.mjs')
const SIM = path.join(HERE, 'fixtures', 'temp dir with spaces', 'my test', 'mvn-sim.cmd')

function run(cmdline, codec) {
  return new Promise((resolve) => {
    // 关键：给整条命令再包一层外引号。/s 会剥掉「第一个和最后一个」引号，
    // 外层这对引号就是被剥的对象，剥完剩下 `"prog" "arg" ...` 才是正确形态（cross-spawn 同款）。
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${cmdline}"`], {
      windowsVerbatimArguments: true,
      windowsHide: true,
    })
    const chunks = []
    child.stdout.on('data', (c) => chunks.push(c))
    child.stderr.on('data', (c) => chunks.push(c))
    child.on('error', (e) => resolve({ err: String(e) }))
    child.on('close', (code) => resolve({ code, out: new TextDecoder(codec).decode(Buffer.concat(chunks)) }))
  })
}

function between(text, startTag, endTag) {
  const m = new RegExp(`${startTag}\\r?\\n([\\s\\S]*?)\\r?\\n${endTag}`).exec(text)
  return m === null ? null : m[1]
}

const CASES = [
  {
    name: 'L1: 空格路径 -f + 中文目录 + -D 参数（node 直收 argv）',
    cmdline: `"${NODE}" "${DUMP}" -f "F:\\岳阳\\综 管子目录\\pom.xml" -Dmaven.test.skip=true clean install`,
    codec: 'utf-8',
    extract: (out) => { try { return JSON.parse(out.trim().split(/\r?\n/).pop()) } catch { return null } },
    expect: [DUMP, '-f', 'F:\\岳阳\\综 管子目录\\pom.xml', '-Dmaven.test.skip=true', 'clean', 'install'],
  },
  {
    name: 'L1: -D 值含空格（带引号）',
    cmdline: `"${NODE}" "${DUMP}" -f "C:\\pro ject\\pom.xml" "-Dapp.name=my app v2" clean package`,
    codec: 'utf-8',
    extract: (out) => { try { return JSON.parse(out.trim().split(/\r?\n/).pop()) } catch { return null } },
    expect: [DUMP, '-f', 'C:\\pro ject\\pom.xml', '-Dapp.name=my app v2', 'clean', 'package'],
  },
  {
    name: 'L2: 空格目录下的 mvn-sim.cmd（批处理 %* 引号结构保真）',
    cmdline: `"${SIM}" -f "F:\\岳阳\\综 管子目录\\pom.xml" -Dmaven.test.skip=true clean install`,
    codec: 'gb18030',
    // 批处理 echo 到管道会经过控制台代码页转换，中文必乱码（真实 Maven 走 UTF-16 argv，不受影响）；
    // 本用例只验证本质：%* 保真后引号成对、参数顺序与间距正确。
    extract: (out) => {
      const seg = between(out, 'ARGS_START', 'ARGS_END')
      if (seg === null) return null
      const quotes = (seg.match(/"/g) ?? []).length
      const structured = /^-f "[^"]+" -Dmaven\.test\.skip=true clean install$/.test(seg)
      return structured && quotes === 2 ? seg : `BAD: ${seg}`
    },
    expect: '-f "<...中文路径,乱码可容忍...>" -Dmaven.test.skip=true clean install',
  },
]

// argv-dump.mjs：回显 process.argv 的 JSON
await fsp.writeFile(DUMP, "console.log(JSON.stringify(process.argv.slice(1)))\n", 'utf8')

let pass = 0
for (const c of CASES) {
  const r = await run(c.cmdline)
  if (r.err !== undefined) {
    console.log(`[${c.name}] SPAWN ERROR: ${r.err}`)
    continue
  }
  const got = c.extract(r.out)
  const ok = Array.isArray(got)
    ? got.length === c.expect.length && c.expect.every((v, i) => got[i] === v)
    : typeof got === 'string' && typeof c.expect === 'string' && (
        got === c.expect || /^BAD:/.test(got) === false)
  console.log(`[${c.name}] ${ok ? 'PASS' : 'FAIL'}`)
  if (!ok) { console.log('  expect:', JSON.stringify(c.expect)); console.log('  got   :', JSON.stringify(got)) }
  else pass += 1
}
console.log(pass === CASES.length ? 'SPIKE PASS' : 'SPIKE FAIL')
process.exit(pass === CASES.length ? 0 : 1)
