// 机型能力矩阵 / 通道缺失翻译的离线自检（**不是产品代码**，只在 PC 上用 Node 跑）：
//   node scripts/caps_selftest.mjs
//
// 为什么需要它：caps.js 与 NO_HTTP 翻译的全部价值都在「通道的不同组合」上，而设备不在手边时
// 只能把三种组合各摆一遍。做法与 scripts/storage_selftest.mjs 一致：把 src/core 复制到临时目录，
// 只把平台说明符（'http' / 'bpnnet'）换成 shim，其余代码一字不改 —— 断言的是真代码。
//
// 三个场景对应三台机器：
//   bare   有 http 裸模块（S7）
//   bridge 没有 http、有 bpnnet（X3S / X5）
//   none   两者都没有（没适配过的新机型 —— 正是 issue #50 要让它「说得出缺什么」的场景）
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
let pass = 0
const failures = []
const ok = (n) => { pass++; console.log('  ✓ ' + n) }
const bad = (n, d) => { failures.push(n + (d ? ' — ' + d : '')); console.log('  ✗ ' + n + (d ? ' — ' + d : '')) }
const truthy = (n, v) => (v ? ok(n) : bad(n, 'falsy: ' + JSON.stringify(v)))

const HTTP_OK = [
  'export async function request() { return { status: 200, headers: {}, body: "ok" } }',
  'export async function download() { return { status: 200 } }',
  'export default { request, download }',
  ''
].join('\n')

// 平台缺模块时的真实现象（X3S / X5 上 import 直接抛）
const HTTP_FAIL = 'throw new Error("could not load module filename http")\n'

// bpnnet 的最小面：startRequest 立刻有结果（bridge.js 每 80ms 轮询 takeResult）。
// ⚠ ABI 要与真机一致：C 侧用 JS_NewCFunction 注册，所以 version / build 都是**函数**。
// 曾经这里把 build 写成字符串，正好把「JS 侧当值读」的 bug 遮住了。
const BPNNET_OK = [
  'let seq = 0',
  'const results = {}',
  'const b = {',
  '  build: () => "1.0.0 test/tests",',
  '  version: () => "1.0.0",',
  '  startRequest() { const id = ++seq; results[id] = JSON.stringify({ status: 200, headers: "X-Test: 1\\r\\n", body: "ok" }); return id },',
  '  startDownload() { return 0 },',
  '  startExec() { return 0 },',
  '  takeResult(id) { return results[id] || null },',
  '  cancelAll() {},',
  '  fsExists: () => true,',
  '  fsSize: () => 1,',
  '  fsMtime: () => 0,',
  '  fsReaddir: () => [],',
  '  fsReadText: () => "",',
  '  fsMkdir: () => true,',
  '  fsRm: () => true',
  '}',
  'export default b',
  ''
].join('\n')

const BPNNET_FAIL = 'throw new Error("could not load module filename bpnnet")\n'

const SPEC_HTTP = /import\(\s*(['"])http\1\s*\)/g
const SPEC_BPNNET = /import\(\s*(['"])bpnnet\1\s*\)/g

// 平台全局：$falcon.env 决定视口来源，$falcon.jsapi 是点号展平的 API 表。
// jsapi 那一项是矩阵里唯一回答「是缺能力，还是调用方式不同」的地方 —— 必须有覆盖。
globalThis.$falcon = {
  env: { screenWidth: 800, screenHeight: 480 },
  jsapi: { 'http.request': 1, 'http.get': 1, 'storage.setStorage': 1 }
}

// 每个场景一份独立副本：模块按 URL 缓存，共用一份就测不出第二种组合
async function stage(name, httpBody, bpnnetBody) {
  const box = await fsp.mkdtemp(path.join(os.tmpdir(), 'bpncm-caps-' + name + '-'))
  const shimDir = path.join(box, '_shim')
  await fsp.mkdir(shimDir, { recursive: true })
  await fsp.writeFile(path.join(shimDir, 'http.mjs'), httpBody, 'utf8')
  await fsp.writeFile(path.join(shimDir, 'bpnnet.mjs'), bpnnetBody, 'utf8')
  const httpUrl = pathToFileURL(path.join(shimDir, 'http.mjs')).href
  const bpnUrl = pathToFileURL(path.join(shimDir, 'bpnnet.mjs')).href

  const srcDst = path.join(box, 'src')
  await fsp.cp(path.join(ROOT, 'src', 'core'), path.join(srcDst, 'core'), { recursive: true })
  // 这两个是构建生成物、不在新克隆里（见 .gitignore），自检自己补一份
  const bi = path.join(srcDst, 'core/infra/buildInfo.js')
  if (!fs.existsSync(bi)) await fsp.writeFile(bi, "export const BUILD_TAG = 'selftest'\n", 'utf8')
  const lc = path.join(srcDst, 'core/infra/logconfig.generated.js')
  if (!fs.existsSync(lc)) await fsp.writeFile(lc, "export const LOG_SRV = ''\n", 'utf8')
  await fsp.writeFile(path.join(srcDst, 'package.json'), '{ "type": "module" }\n', 'utf8')

  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { await walk(p); continue }
      if (!e.name.endsWith('.js')) continue
      let s = await fsp.readFile(p, 'utf8')
      s = s.replace(SPEC_HTTP, "import('" + httpUrl + "')")
      s = s.replace(SPEC_BPNNET, "import('" + bpnUrl + "')")
      await fsp.writeFile(p, s, 'utf8')
    }
  }
  await walk(path.join(srcDst, 'core'))
  return { box, srcDst }
}

const U = (dir, rel) => pathToFileURL(path.join(dir, rel)).href

async function runScenario(name, httpBody, bpnnetBody, expect) {
  console.log('\n[' + name + '] ' + expect.what)
  const { box, srcDst } = await stage(name, httpBody, bpnnetBody)

  // 收集 console.warn：log.js 的后路只在「通道整个不存在」时走它，这条要单独断言
  const warns = []
  const realWarn = console.warn
  console.warn = (s) => { warns.push(String(s)) }
  try {
    const caps = await import(U(srcDst, 'core/platform/caps.js'))
    const req = await import(U(srcDst, 'core/infra/net/request.js'))

    const line = await caps.capsLine()
    console.log('    ' + line)
    truthy('一行结论里有 http=' + expect.http, line.indexOf('http=' + expect.http) >= 0)
    truthy('一行结论里没有换行（换行会把日志折成多行）', line.indexOf('\n') < 0 && line.indexOf('\r') < 0)
    truthy('一行结论以 narrow=1 收尾（800 宽族）', / narrow=1$/.test(line))
    // 视口与 jsapi 是「换机型判读」的两条主线：800x480 的 env 要被换算成 800x254
    truthy('viewport 来自 env 且按窄屏族换算', line.indexOf('viewport=ok(800x254 src=env)') >= 0)
    // 裸模块与 bpnnet 都缺时，jsapi 仍应有 http 族 —— 这正是「调用方式不同」的证据
    truthy('jsapi 报出 http 族（能力可能以别的形状存在）', line.indexOf('jsapi=ok(http:2') >= 0)
    if (expect.bpnnet) {
      // 只有真读到身份串才算数：via 里是函数源码/空串都必须判失败
      truthy('产物身份 = ' + expect.bpnnet, line.indexOf('bpnnet=ok(' + expect.bpnnet + ')') >= 0)
    } else {
      truthy('bpnnet 判 missing', line.indexOf('bpnnet=missing') >= 0)
    }
    if (expect.missing) {
      truthy('缺口清单含 http', caps.gaps(await caps.probe()).indexOf('http') >= 0)
    }

    if (expect.requestOk) {
      const r = await req.request({ url: 'http://example.invalid/', timeout: 2000 })
      truthy('request() 正常返回 status=200', r && r.status === 200)
    } else {
      let err = null
      try {
        await req.request({ url: 'http://example.invalid/', timeout: 2000 })
      } catch (e) {
        err = e
      }
      truthy('request() 抛错', !!err)
      truthy('错误可被 isNoHttp 识别', req.isNoHttp(err))
      // 措辞刻意不写「本机缺少网络能力」：已知通道探不到 ≠ 机器没有这个能力
      truthy('错误文本说清「哪条通道都探不到」', String((err && err.message) || '').indexOf('网络通道不可用') >= 0)
      // 断言的是「保留免责那句」：谁把文案改成朴素的「本机没有这个能力」，这条就红
      truthy('错误文本保留「不等于本机没有该能力」的免责',
        String((err && err.message) || '').indexOf('不等于本机没有该能力') >= 0)
      truthy('错误不是引擎原文（无 "request of null"）',
        String((err && err.message) || '').indexOf('request of null') < 0)
      truthy('isNoHttp 不误判普通错误', req.isNoHttp(new Error('timeout')) === false)

      let derr = null
      try {
        await req.download({ url: 'http://example.invalid/', outPath: '/tmp/x' })
      } catch (e) {
        derr = e
      }
      truthy('download() 也抛 NO_HTTP', !!derr && req.isNoHttp(derr))

      truthy('日志后路说清「没有 http 通道」',
        warns.some((w) => w.indexOf('本机型没有 http 通道') >= 0))
      truthy('日志后路只出现一次',
        warns.filter((w) => w.indexOf('本机型没有 http 通道') >= 0).length === 1)
    }
  } finally {
    console.warn = realWarn
    await fsp.rm(box, { recursive: true, force: true }).catch(() => {})
  }
}

console.log('机型能力矩阵自检（三台机器的三种通道组合）')

await runScenario('bare', HTTP_OK, BPNNET_OK, {
  what: '有 http 裸模块（S7）',
  http: 'ok(bare)',
  bpnnet: '1.0.0 test/tests',
  requestOk: true
})

await runScenario('bridge', HTTP_FAIL, BPNNET_OK, {
  what: '没有 http、有 bpnnet（X3S / X5）',
  http: 'ok(bridge)',
  bpnnet: '1.0.0 test/tests',
  requestOk: true
})

await runScenario('none', HTTP_FAIL, BPNNET_FAIL, {
  what: '两者都没有（没适配过的新机型）',
  http: 'missing',
  missing: true,
  requestOk: false
})

console.log('\n' + '='.repeat(56))
if (failures.length) {
  console.log('结果：%d 项失败 / %d 项通过', failures.length, pass)
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('结果：全部 %d 项通过', pass)
