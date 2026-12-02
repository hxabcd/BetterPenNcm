#!/usr/bin/env node

// 原生桥门面自检（**不是产品代码**，只在 PC 上用 Node 跑）：node scripts/bridge_selftest.mjs
//
// 守的是 src/core/platform/bridge.js 的契约：它是全工程唯一的平台能力入口，改了它的取值形态 /
// 归一化 / 体检结果，真机上的表现是「某个能力静默变成空」——没有设备时只能靠这里钉住。
// 四种形状各断言 summary() 的 bridge / level / line：
//   1. {Shell, Fetch, Datas, Dbase}       → bridge=1 level=ok
//   2. {default: {Shell, …}}（包一层）     → 同上（多形态取值生效）
//   3. 缺 Fetch（其余可用）                → bridge=1 level=info，line 里 fetch=0
//   4. 完全缺失 / 无原生模块               → bridge=0 level=warn，调用返回 null / 空且不抛
// 每种形状用独立的模块实例（import 带 query 后缀），避免 bridge.js 里的进程级缓存串味。
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
const BRIDGE = pathToFileURL(path.join(ROOT, 'src', 'core', 'platform', 'bridge.js')).href

let pass = 0
const failures = []
const ok = (n) => {
  pass++
  console.log('  ✓ ' + n)
}
const bad = (n, d) => {
  failures.push(n + (d ? ' — ' + d : ''))
  console.log('  ✗ ' + n + (d ? ' — ' + d : ''))
}
const eq = (n, got, want) =>
  JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want))
const truthy = (n, v) => (v ? ok(n) : bad(n, 'falsy'))
const has = (n, s, sub) => (String(s).indexOf(sub) >= 0 ? ok(n) : bad(n, JSON.stringify(s) + ' 不含 ' + JSON.stringify(sub)))

/** 起一个独立的 bridge.js 实例，并把它看到的原生模块固定成 mod */
async function freshBridge(mod, tag) {
  if (mod) globalThis.__bridge_mod = mod
  else delete globalThis.__bridge_mod
  return import(BRIDGE + '?case=' + tag)
}

// 假模块：记下调用参数（断言归一化用），takeResult 按队列吐 JSON
function fakeModule(opts) {
  const o = opts || {}
  const log = []
  const queue = o.results || []
  const mod = {
    takeResult: (id) => (queue.length ? JSON.stringify(queue.shift()) : null),
    cancelAll: () => log.push(['cancelAll']),
    version: () => 'bridge/1 curl=/pkg/libs/libcurl_x.so sqlite=/pkg/libs/libsqlite3_x.so'
  }
  if (o.shell !== false) {
    mod.Shell = {
      exec: function (cmd, timeoutMs, maxBuffer) {
        log.push(['Shell.exec', cmd, timeoutMs, maxBuffer])
        return 7
      },
      cancelAll: () => log.push(['Shell.cancelAll'])
    }
  }
  if (o.fetch !== false) {
    mod.Fetch = {
      request: function (url, method, headersText, body, timeoutMs) {
        log.push(['Fetch.request', url, method, headersText, body, timeoutMs])
        return 11
      },
      download: function (url, outPath, headersText, timeoutMs) {
        log.push(['Fetch.download', url, outPath, headersText, timeoutMs])
        return 12
      }
    }
  }
  if (o.datas !== false) {
    mod.Datas = {
      exists: (p) => p === '/a',
      stat: (p) => (p === '/a' ? '{"size":42,"mtimeMs":1000,"isDir":false}' : null),
      readdir: (p) => (p === '/d' ? '["x.mp3","c.jpg"]' : '[]'),
      readText: (p, max) => (p === '/t' ? 'hello' : null),
      writeText: () => true,
      mkdir: () => true,
      rm: function (p, recursive) {
        log.push(['Datas.rm', p, recursive])
        return true
      },
      rename: () => true
    }
  }
  if (o.dbase !== false) {
    mod.Dbase = { Database: function () {}, Statement: function () {} }
  }
  return { mod, log }
}

console.log('\n[1] 四种形状：完整的原生模块')
{
  const { mod, log } = fakeModule({
    results: [
      {
        status: 200,
        headers: 'Content-Type: application/json\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n',
        body: '{"ok":1}'
      },
      { code: 0, stdout: 'ok\n', stderr: '' }
    ]
  })
  const m = await freshBridge(mod, 'full')
  const s = await m.summary()
  eq('bridge 位', s.bridge, true)
  eq('四项布尔', [s.shell, s.fetch, s.datas, s.dbase], [true, true, true, true])
  eq('level', s.level, 'ok')
  eq('line', s.line, 'shell=1 fetch=1 datas=1 dbase=1')
  has('version 带库路径', m.version(), 'curl=/pkg/libs/libcurl_x.so')

  // Fetch：headers 对象 → CRLF 文本；响应头文本 → 小写对象（多值折叠成数组，set-cookie 靠它）
  const fetch = await m.getFetch()
  const req = await fetch.request({ url: 'https://a/b', method: 'POST', headers: { 'X-A': 1 }, data: 'д' })
  eq('Fetch.request 参数', log[0], ['Fetch.request', 'https://a/b', 'POST', 'X-A: 1', 'д', 12000])
  eq('status', req.status, 200)
  eq('响应头小写化', req.headers['content-type'], 'application/json')
  eq('set-cookie 保真（两条成数组）', req.headers['set-cookie'], ['a=1', 'b=2'])
  eq('body', req.body, '{"ok":1}')

  // Shell：只接受 /bin/sh -c 形态
  const shell = await m.getShell()
  const r = await shell.exec('/bin/sh', ['-c', 'ls'], { timeout: 1000 })
  eq('Shell.exec 参数', log[1], ['Shell.exec', 'ls', 1000, 262144])
  eq('Shell.exec 结果', r, { code: 0, stdout: 'ok\n', stderr: '' })
  let threw = ''
  await shell.exec('/bin/ls', ['-l'], {}).catch((e) => {
    threw = String((e && e.message) || e)
  })
  has('非 /bin/sh -c 形态要拒', threw, '/bin/sh')

  // Datas：JSON 文本 → fs 形状；rm 必须递归（非空目录）
  const datas = await m.getDatas()
  eq('exists', await datas.exists('/a'), true)
  eq('stat 归一化', await datas.stat('/a'), { size: 42, mtimeMs: 1000, isDir: false })
  eq('stat 缺失给 null', await datas.stat('/zz'), null)
  eq('readdir 归一化', await datas.readdir('/d'), ['x.mp3', 'c.jpg'])
  eq('readdir 缺失给空数组', await datas.readdir('/none'), [])
  eq('readFile', await datas.readFile('/t'), 'hello')
  eq('readFile 缺失给空串', await datas.readFile('/none'), '')
  await datas.rm('/d')
  eq('rm 递归', log[2], ['Datas.rm', '/d', 1])

  const dbase = await m.getDbase()
  eq('Dbase.Database 可取', typeof dbase.Database, 'function')
}

console.log('\n[2] 四种形状：default 包一层')
{
  const { mod } = fakeModule()
  const m = await freshBridge({ default: mod }, 'wrapped')
  const s = await m.summary()
  eq('bridge 位', s.bridge, true)
  eq('level', s.level, 'ok')
  eq('line', s.line, 'shell=1 fetch=1 datas=1 dbase=1')
  truthy('getDatas 可用', !!(await m.getDatas()))
}

console.log('\n[3] 四种形状：缺 Fetch')
{
  const { mod } = fakeModule({ fetch: false })
  const m = await freshBridge(mod, 'nofetch')
  const s = await m.summary()
  eq('bridge 位仍为真', s.bridge, true)
  eq('level', s.level, 'info')
  has('line 里 fetch=0', s.line, 'fetch=0')
  eq('getFetch 给 null', await m.getFetch(), null)
  eq('getDatas 仍可用', typeof (await m.getDatas()).exists, 'function')
}

console.log('\n[4] 四种形状：完全没有原生模块')
{
  const m = await freshBridge(null, 'none')
  const s = await m.summary()
  eq('bridge 位', s.bridge, false)
  eq('level', s.level, 'warn')
  has('line 说明未加载', s.line, '原生模块未加载')
  eq('四个取值全 null', [await m.getShell(), await m.getFetch(), await m.getDatas(), await m.getDbase()], [
    null,
    null,
    null,
    null
  ])
  eq('version 空', m.version(), '')
  m.cancelAll() // 不能抛
  ok('缺模块时 cancelAll 不抛')
}

console.log('\n[5] 结果不足 / 超时的安全默认')
{
  const { mod } = fakeModule({ results: [] })
  const m = await freshBridge(mod, 'empty')
  const shell = await m.getShell()
  const t0 = Date.now()
  // takeResult 永远 null → pollJob 到 deadline（timeout + 5s 兜底，见 bridge.js）才 resolve null。
  // 这里 timeout 传 1ms，所以约 5s 后必然拿到 null：断言它就等于钉住「拿不到结果 = 安全 null，不抛」。
  const r = await shell.exec('/bin/sh', ['-c', 'true'], { timeout: 1 })
  eq('取不到结果 → null（不抛）', r, null)
  const dt = Date.now() - t0
  truthy('等的是兜底 deadline（≥4s），不是立刻假装成功', dt >= 4000)
}

delete globalThis.__bridge_mod

console.log('\n' + (failures.length ? '✗ ' + failures.length + ' 处失败（' + pass + ' 通过）' : '✓ 全部通过（' + pass + ' 项）'))
if (failures.length) {
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
process.exit(0)
