

// 下载元数据 / 退出对账离线自检（**不是产品代码**，只在 PC 上用 Node 跑）：node scripts/download_selftest.mjs
// 做法：整棵 src 复制到临时目录，只把原生桥注入成 globalThis.__bridge_mod（bridge.js 的 load() 优先取它），其余代码一字不改。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeFakeBridge } from './lib/fakebridge.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
let pass = 0
const failures = []
const ok = (n) => { pass++; console.log('  ✓ ' + n) }
const bad = (n, d) => { failures.push(n + (d ? ' — ' + d : '')); console.log('  ✗ ' + n + (d ? ' — ' + d : '')) }
const eq = (n, g, w) => (JSON.stringify(g) === JSON.stringify(w) ? ok(n) : bad(n, 'got=' + JSON.stringify(g) + ' want=' + JSON.stringify(w)))
const truthy = (n, v) => (v ? ok(n) : bad(n, 'falsy'))

async function prepareTree(sandbox) {
  const srcDst = path.join(sandbox, 'src')
  for (const axis of ['core', 'ui', 'services']) {
    await fsp.cp(path.join(ROOT, 'src', axis), path.join(srcDst, axis), { recursive: true })
  }
  const logCfg = path.join(srcDst, 'core/infra/logconfig.generated.js')
  if (!fs.existsSync(logCfg)) await fsp.writeFile(logCfg, "export const LOG_SRV = ''\n")
  const buildInfo = path.join(srcDst, 'core/infra/buildInfo.js')
  if (!fs.existsSync(buildInfo)) await fsp.writeFile(buildInfo, "export const BUILD_TAG = 'selftest'\n")
  await fsp.writeFile(path.join(srcDst, 'package.json'), '{"type":"module"}\n')
  return srcDst
}

const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'bpncm-dl-'))
const fake = makeFakeBridge({ shDir: path.join(sandbox, '_sh') })
globalThis.__bridge_mod = fake.mod

// 空间门槛要控制「剩余空间」：给每条 shell 命令前置一个假 df（shell 函数，不留文件、不用 exec 位）。
// 剩余 KB 从环境变量读，每条命令现取 —— 产品代码只认 `df -k /userdisk | tail -1 | awk '{print $4}'`。
// 不设 BPNCM_FAKE_DF_KB 时为 0 = 读不到空间（前面的用例照旧「不做判断」）
const SHELL_PREFIX = 'df() { echo "Filesystem 1K-blocks Used Available Use% Mounted on"; ' +
  'echo "/dev/root 3500000 2000000 ${BPNCM_FAKE_DF_KB:-0} 40% /userdisk"; }\n'
{
  const rawExec = fake.mod.Shell.exec
  fake.mod.Shell.exec = function (cmd, timeoutMs, maxBuffer) {
    return rawExec(SHELL_PREFIX + cmd, timeoutMs, maxBuffer)
  }
}

const dataDir = path.join(sandbox, 'appdata')
await fsp.mkdir(path.join(dataDir, 'downloads'), { recursive: true })
globalThis.$dataDir = dataDir + '/'

console.log('下载稳定性自检（沙箱 ' + sandbox + '）\n')
const srcDst = await prepareTree(sandbox)
const U = (n) => pathToFileURL(path.join(srcDst, n)).href

const paths = await import(U('core/infra/paths.js'))
const db = await import(U('core/platform/db.js'))
const cache = await import(U('services/player/cache.js'))
const media = await import(U('services/player/media.js'))
const localmeta = await import(U('services/player/localmeta.js'))
const store = await import(U('core/infra/store.js'))
const scheduler = await import(U('services/player/scheduler.js'))
const fetcher = await import(U('services/player/fetcher.js'))
const download = await import(U('services/player/download.js'))
const exec = await import(U('core/platform/exec.js'))

// Windows 沙箱/受限环境可能禁止 fork：promote 需要 mv（exec），此时跳过转正断言，
// 其余（元数据/判重/退出）仍可完整验证。
const canExec = await exec.has('curl')

await db.ensureStateDb()
await db.open()

console.log('1) begin 先写基础元数据，put 写完成态并清标记')
const begun = await cache.beginMeta(
  { id: 1, name: '歌名', artist: '歌手', durationMs: 123456, cover: 'http://c' },
  'exhigh', 1000, false
)
truthy('begin 返回记录', !!begun)
const m1 = await cache.warmMeta(1)
eq('begin 写入歌名', m1 && m1.n, '歌名')
eq('begin 写入待续传档位', m1 && m1.p, 'exhigh')
eq('begin 写入预期大小', m1 && m1.z, 1000)
eq('begin 记录 fresh(f=1)', m1 && m1.f, 1)
eq('begin 不提前写档位 q', m1 && m1.q, undefined)
const put1 = await cache.putMeta({ id: 1, name: '歌名', artist: '歌手', durationMs: 123456, cover: 'http://c' }, 320000, 'mp3', 'exhigh')
truthy('put 返回落库成功', put1 && put1.ok === true)
const m1b = await media.readMeta(1, 'download')
eq('put 写入实际码率', m1b && m1b.b, 320000)
eq('put 写入容器', m1b && m1b.y, 'mp3')
eq('put 写入档位', m1b && m1b.q, 'exhigh')
eq('put 清掉 p', m1b && m1b.p, '')
eq('put 清掉 z', m1b && m1b.z, 0)

const dlRoot = paths.downloadsDir()
function makeTrack(id, ext, size) {
  const dir = path.join(dlRoot, String(id))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'track.' + ext), Buffer.alloc(size || 40000, 1))
  return dir
}
function makePart(id, ext, size) {
  const dir = path.join(dlRoot, String(id))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'track.' + ext + '.part'), Buffer.alloc(size || 40000, 2))
  return dir
}

makePart(3, 'flac', 40000)
fs.writeFileSync(path.join(dlRoot, '3', 'track.flac.part.rc'), '0')
await media.writeMeta(3, 'download', { n: '残片歌', p: 'lossless', z: 40000, f: 1 })

fs.mkdirSync(path.join(dlRoot, '4'), { recursive: true })
fs.writeFileSync(path.join(dlRoot, '4', 'track.mp3.rc'), '0')

makeTrack(5, 'mp3', 40000)
await media.writeMeta(5, 'download', { n: '索引歌', a: '索引歌手', d: 1000, p: 'exhigh', z: 0, f: 1 })

// 有音频、元数据只剩 {p}+f=0（升级中断）：只补名字，p 必须保留给下次下载
makeTrack(8, 'mp3', 40000)
await media.writeMeta(8, 'download', { n: '', a: '', d: 0, p: 'lossless', z: 40000, f: 0 })

await localmeta.putIndex(5, {
  song: { name: '索引歌', durationMs: 1000, fee: 0 },
  album: { id: 9, name: '索引专辑', cover: 'http://cover' },
  artists: [{ id: 8, name: '索引歌手' }],
  publishTime: 0,
  trackNo: 1,
  disc: '',
  popularity: 0
})
await localmeta.putIndex(8, {
  song: { name: '升级歌', durationMs: 2000, fee: 0 },
  album: { id: 9, name: '索引专辑', cover: 'http://cover' },
  artists: [{ id: 8, name: '索引歌手' }],
  publishTime: 0,
  trackNo: 2,
  disc: '',
  popularity: 0
})

console.log('\n2) 启动对账：补元数据 / 转正残片 / 清临时文件')
const rec = await download.reconcileDownloads()
truthy('对账至少扫描到构造的目录', rec.scanned >= 3)
if (canExec) {
  truthy('完整残片已转正', fs.existsSync(path.join(dlRoot, '3', 'track.flac')))
  truthy('转正后 .part 已消失', !fs.existsSync(path.join(dlRoot, '3', 'track.flac.part')))
  const m3 = await media.readMeta(3, 'download')
  eq('转正后写入档位', m3 && m3.q, 'lossless')
  eq('转正后清掉 p', m3 && m3.p, '')
} else {
  console.log('  - 当前环境不能 fork/exec（mv 不可用），跳过残片转正断言')
}
truthy('孤立 .rc 已清掉', !fs.existsSync(path.join(dlRoot, '4', 'track.mp3.rc')))
const m5 = await media.readMeta(5, 'download')
eq('p-only 行补出档位', m5 && m5.q, 'exhigh')
eq('p-only 行清掉 p', m5 && m5.p, '')
const m8 = await media.readMeta(8, 'download')
eq('升级中断行只补名字', m8 && m8.n, '升级歌')
eq('升级中断行保留 p（给下次续传/重下）', m8 && m8.p, 'lossless')
eq('升级中断行不冒充档位', m8 && m8.q, undefined)
traceNote(rec)

function traceNote(r) {
  console.log('    （对账统计：补 ' + r.repaired + ' / 转正 ' + r.promoted + ' / 清 ' + r.cleaned + '）')
}

console.log('\n3) 下载判重：完整元数据跳过；证据不足重下')
makeTrack(6, 'mp3', 40000)
// f 缺省 = 旧版本残留的元数据
await media.writeMeta(6, 'download', { n: '证据不足', p: 'exhigh' }) 
makeTrack(7, 'mp3', 40000)
await media.writeMeta(7, 'download', { n: '已完整', q: 'exhigh', y: 'mp3', b: 320000, p: '', f: 0 })

let fakeCalls = []
scheduler.setDownloaderForTest(async function (song) {
  fakeCalls.push(String(song.id))
  return { ok: true, path: paths.trackFile(song.id, 'mp3', 'download'), size: 40000 }
})

const r6 = await download.downloadSongs([{ id: 6, name: '证据不足', artist: '', durationMs: 0, cover: '' }])
eq('证据不足的旧行会重下', fakeCalls, ['6'])
eq('重下计为成功', r6 && r6.ok, 1)
fakeCalls = []
const r7 = await download.downloadSongs([{ id: 7, name: '已完整', artist: '', durationMs: 0, cover: '' }])
eq('元数据完整且档位够 → 跳过', r7 && r7.skipped, 1)
eq('跳过时不会调用下载器', fakeCalls, [])
const pending = await store.getStorage(store.KEY_DL_PENDING)
eq('正常结束后清掉待续传快照', pending, null)

console.log('\n4) 退出收尾')
await download.stopForExit()
truthy('stopForExit 置退出标志', fetcher.isStopping() === true)
download.resetExit()
truthy('closeApp 失败时可复位', fetcher.isStopping() === false)

console.log('\n5) 空间门槛：放不下就整批拒绝，快照与队列都不动')
if (!(await exec.has('df'))) {
  console.log('  - 当前环境的 df 不可用（exec 通道缺失），跳过空间门槛断言')
} else {
  const calls = []
  scheduler.setDownloaderForTest(async function (song) {
    calls.push(String(song.id))
    return { ok: true, path: paths.trackFile(song.id, 'mp3', 'download'), size: 40000 }
  })
  const songOk = { id: 30, name: '空间够', artist: '', durationMs: 240000, cover: '' }
  const songNo = { id: 31, name: '空间不够', artist: '', durationMs: 240000, cover: '' }
  const fakeFreeKb = function (kb) { process.env.BPNCM_FAKE_DF_KB = String(kb) }

  fakeFreeKb(1000000) // 约 976MB 可用
  const sp1 = await download.spaceCheck([songOk])
  eq('可用空间 = df 可用 − 系统预留', sp1.usable,
    1000000 * 1024 - cache.SPACE_RESERVE_BYTES)
  eq('放得下时不判紧', sp1.tight, false)
  const rOk = await download.downloadSongs([songOk])
  eq('空间充足时照常下发', calls, ['30'])
  eq('空间充足时下载成功', rOk && rOk.ok, 1)

  fakeFreeKb(60000) // 58.6MB 可用，低于 100MB 预留 → 可下载空间为 0
  const rNo = await download.downloadSongs([songNo])
  eq('空间不足时一首都不下发', calls, ['30'])
  eq('结果带空间不足标记', !!(rNo && rNo.space && rNo.space.tight), true)
  eq('拒绝时 ok 为 0', rNo && rNo.ok, 0)
  truthy('提示句写明需求与可用', /空间不足：需约 .+，可用 .+/.test(String(rNo && rNo.error)))
  eq('被拒的批次不进待续传快照', await store.getStorage(store.KEY_DL_PENDING), null)

  // 续传同样被拒：待续传快照必须原样留着（腾出空间后下次启动还能续）
  await store.setStorage(store.KEY_DL_PENDING,
    JSON.stringify([{ id: 32, name: '待续传', q: 'exhigh', origin: 'manual', at: 1 }]))
  const rResume = await download.downloadSongs(
    [{ id: 32, name: '待续传', artist: '', durationMs: 240000, cover: '' }])
  eq('续传同样被拒', !!(rResume && rResume.space && rResume.space.tight), true)
  const left = JSON.parse((await store.getStorage(store.KEY_DL_PENDING)) || 'null')
  eq('续传被拒后快照保留', left && left.length, 1)
}

console.log('\n6) 缓存空间底线：盘快满时按最久没播的滚，正在放的不动')
{
  const cacheRoot = paths.cacheDir()
  const mkCache = function (id, playedAt) {
    const dir = path.join(cacheRoot, String(id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'track.mp3'), Buffer.alloc(40000, 3))
    return media.writeMeta(id, 'cache', { n: '缓存' + id, u: playedAt })
  }
  const dirOf = function (id) { return path.join(cacheRoot, String(id)) }
  await mkCache(101, 1000) // 最久没播
  await mkCache(102, 2000)
  await mkCache(103, 3000) // 正在播放
  cache.setCacheProtectHook(function () { return [103] })
  process.env.BPNCM_FAKE_DF_KB = '20000' // 19.5MB 可用，远低于 100MB 预留
  const r = await cache.enforceCacheLimit()
  eq('最久没播的先被滚掉', fs.existsSync(dirOf(101)), false)
  eq('正在播放的不被滚掉', fs.existsSync(dirOf(103)), true)
  eq('腾不出预留线就一直滚到没得滚', r.removed, 2)
}

console.log('\n========================================================')
if (failures.length) {
  console.log('失败 ' + failures.length + ' 项 / 通过 ' + pass + ' 项')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('结果：全部 ' + pass + ' 项通过')
}
