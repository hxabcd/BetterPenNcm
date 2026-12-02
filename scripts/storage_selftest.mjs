

// 存储层离线集成自检（**不是产品代码**，只在 PC 上用 Node 跑）：node scripts/storage_selftest.mjs
// 为什么需要它：存储层的核心结论（SQLite 通道 / kv 文档表 / 每曲一目录 / 迁移幂等）全都落在平台边界上
// （$dataDir、只读文件系统、shell 命令），设备不在手边时只能「用真实文件系统 + 真实 sqlite 扮演平台」来证明跑得起来。
// 做法：把 src/ 整棵复制到临时目录，只把原生桥注入成 globalThis.__bridge_mod（bridge.js 的 load() 优先取它），其余代码一字不改。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { makeFakeBridge } from './lib/fakebridge.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

let pass = 0
const failures = []
const ok = (n) => { pass++; console.log('  ✓ ' + n) }
const bad = (n, d) => { failures.push(n + (d ? ' — ' + d : '')); console.log('  ✗ ' + n + (d ? ' — ' + d : '')) }
function eq(name, got, want) {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  if (a === b) ok(name)
  else bad(name, 'got=' + a + ' want=' + b)
}
const truthy = (n, v) => (v ? ok(n) : bad(n, 'falsy: ' + JSON.stringify(v)))

async function prepareTree(sandbox) {
  const srcDst = path.join(sandbox, 'src')
  for (const axis of ['core', 'ui', 'services']) {
    await fsp.cp(path.join(ROOT, 'src', axis), path.join(srcDst, axis), { recursive: true })
  }

  const logCfg = path.join(srcDst, 'core/infra/logconfig.generated.js')
  if (!fs.existsSync(logCfg)) await fsp.writeFile(logCfg, "export const LOG_SRV = ''\n")

  const buildInfo = path.join(srcDst, 'core/infra/buildInfo.js')
  if (!fs.existsSync(buildInfo)) await fsp.writeFile(buildInfo, "export const BUILD = 'selftest'\nexport const BUILD_TAG = 'st'\n")

  await fsp.writeFile(path.join(srcDst, 'package.json'), '{"type":"module"}\n')
  return { srcDst }
}

const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'bpncm-store-'))
const fake = makeFakeBridge({ shDir: path.join(sandbox, '_sh') })
globalThis.__bridge_mod = fake.mod

console.log('存储层自检（沙箱 ' + sandbox + '）\n')

const dataDir = path.join(sandbox, 'appdata')
await fsp.mkdir(dataDir, { recursive: true })
globalThis.$dataDir = dataDir + '/' 

const { srcDst } = await prepareTree(sandbox)
console.log('1) 环境')
// 假原生桥注入生效：bridge.js 的 summary() 四项全真（换注入方式后，这条接替原来的「说明符已替换」）
const U = (n) => pathToFileURL(path.join(srcDst, n)).href
const bs = await (await import(U('core/platform/bridge.js'))).summary()
truthy('假原生桥已注入（Shell/Fetch/Datas/Dbase 四项就绪）', bs.shell && bs.fetch && bs.datas && bs.dbase)

const paths = await import(U('core/infra/paths.js'))
const db = await import(U('core/platform/db.js'))
const store = await import(U('core/infra/store.js'))
const media = await import(U('services/player/media.js'))
const fsutil = await import(U('core/platform/fsutil.js'))
const config = (await import(U('core/infra/config.js'))).default
const history = await import(pathToFileURL(path.join(srcDst, 'services/player/history.js')).href)
const session = await import(pathToFileURL(path.join(srcDst, 'services/player/session.js')).href)

console.log('\n2) paths —— 路径形状与唯一真源')

eq('normDir 去尾斜杠且无重复斜杠', paths.normDir(), String(dataDir).replace(/\//g, '\\'))
truthy('dbFile 落在 data 根', paths.dbFile() === paths.normDir() + '/local_index.db')
truthy('stateDbFile 落在 data 根', paths.stateDbFile() === paths.normDir() + '/state.db')
truthy('曲目目录 = <root>/<id>', paths.trackDir(42, 'download') === paths.dataDir() + '/downloads/42')
truthy('paths 不再导出 configFile / stateFile 等文本文件路径', paths.configFile === undefined && paths.stateFile === undefined)
truthy('paths 不再导出 trackMeta / trackLyrics', paths.trackMeta === undefined && paths.trackLyrics === undefined)

console.log('\n3) fsutil —— 只做原生调用（不 fork）')
const beforeFork = fake.execCount()
truthy('ensureDir 建多级目录', await fsutil.ensureDir(path.join(dataDir, 'a/b/c')))
truthy('mkdir 递归后目录存在', await fsutil.fileExists(path.join(dataDir, 'a/b/c')))
truthy('removeTree 递归删除', await fsutil.removeTree(path.join(dataDir, 'a')))
truthy('删完 exists=false', !(await fsutil.fileExists(path.join(dataDir, 'a'))))
eq('建目录/删目录全程 0 次 fork', fake.execCount() - beforeFork, 0)

console.log('\n4) db —— 原生 sqlite3 通道（两个库）')
const conn = await db.ensureDb()
truthy('ensureDb 拿到索引库连接', conn !== null)
const connState = await db.ensureStateDb()
truthy('ensureStateDb 拿到状态库连接', connState !== null)
truthy('状态库和索引库不是同一个连接', conn !== connState)
eq('两个库文件路径不同', paths.dbFile() !== paths.stateDbFile(), true)
truthy('local_index.db 在盘上', fs.existsSync(paths.dbFile()))
truthy('state.db 在盘上', fs.existsSync(paths.stateDbFile()))

{
  const a = new DatabaseSync(paths.dbFile())
  const idxTables = a.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
  a.close()
  const b = new DatabaseSync(paths.stateDbFile())
  const stTables = b.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
  b.close()
  eq('索引库表清单', idxTables, ['album', 'artist', 'playlist', 'playlist_track', 'track', 'track_artist'])
  eq('状态库表清单', stTables, ['kv', 'track_lyric', 'track_meta'])
}

truthy('open() 灌内存', (await db.open()) !== null)
eq('内存态六张索引表', Object.keys(db.data()).sort(),
  ['album', 'artist', 'playlist', 'playlist_track', 'track', 'track_artist'])

const beforeDbFork = fake.execCount()
truthy('upsertSql 写入 track', (await db.exec([
  db.upsertSql('track', [
    { name: 'id', v: 7, raw: true },
    { name: 'name', v: "中文'单引号\"双引号\\反斜杠" },
    { name: 'alias', v: '["别名"]' },
    { name: 'album_id', v: 3, raw: true },
    { name: 'duration', v: 1000, raw: true },
    { name: 'pub', v: 0, raw: true },
    { name: 'track_no', v: 1, raw: true },
    { name: 'disc', v: '' },
    { name: 'pop', v: 0, raw: true },
    { name: 'fee', v: 0, raw: true },
    { name: 'cover', v: '' },
    { name: 'dl_origin', v: 1, raw: true },
    { name: 'added_at', v: 0, raw: true }
  ], 'id')
])) !== false)
eq('写库全程 0 次 fork', fake.execCount() - beforeDbFork, 0)

truthy('kvPut 写配置', await db.kvPut(store.KEY_SETTINGS, '{"rate":1.25}'))
eq('kvGet 读回同一份文本', await db.kvGet(store.KEY_SETTINGS), '{"rate":1.25}')
eq('getStorage 走 kv 表', await store.getStorage(store.KEY_SETTINGS), '{"rate":1.25}')
truthy('setStorage 写入', await store.setStorage(store.KEY_PLAY_HIST, '[{"id":1}]'))
eq('setStorage 后读回', await store.getStorage(store.KEY_PLAY_HIST), '[{"id":1}]')
truthy('removeStorage 删掉', await store.removeStorage(store.KEY_PLAY_HIST))
eq('删完读回 null', await store.getStorage(store.KEY_PLAY_HIST), null)

for (let i = 0; i < 20; i++) store.setStorage(store.KEY_PLAYER_STATE, '{"i":' + i + '}')
await new Promise((r) => setTimeout(r, 200))
eq('合并写只留最新一版', await store.getStorage(store.KEY_PLAYER_STATE), '{"i":19}')

console.log('\n5) media —— 每曲一目录 + 曲目文档在库里')
const tk = path.join(dataDir, 'downloads/42')
await fsutil.ensureDir(tk)
fs.writeFileSync(path.join(tk, 'track.mp3'), Buffer.alloc(40000)) 
const hit = await media.hitAudio(42, 'download')
truthy('hitAudio 命中（>30KB）', hit && hit.size === 40000)
await media.patchMeta(42, 'download', { n: '歌名', b: 320 })
await media.patchMeta(42, 'download', { q: 'exhigh' }) 
const meta = await media.readMeta(42, 'download')
eq('patchMeta 合并保留旧字段', meta && meta.n, '歌名')
eq('patchMeta 合并且更新新字段', meta && meta.q, 'exhigh')
truthy('曲目目录里不再有 metadata.json', !fs.existsSync(path.join(tk, 'metadata.json')))
await media.writeLyrics(42, { lrc: '[00:01]词', pureMusic: 0 })
eq('歌词读回', (await media.readLyrics(42))?.lrc, '[00:01]词')
truthy('曲目目录里不再有 lyrics.json', !fs.existsSync(path.join(tk, 'lyrics.json')))
const listed = await media.listTracks('download')
eq('listTracks 带出元数据', listed.length === 1 && listed[0].meta && listed[0].meta.n, '歌名')
await media.dropTrackDir(42, 'download')
truthy('dropTrackDir 删目录', !fs.existsSync(tk))
eq('dropTrackDir 同时删库里的元数据', await media.readMeta(42, 'download'), null)

console.log('\n6) 上层（config / history / session）走同一个库')
await config.load()
await config.set('rate', 1.5)
eq('config 写后读回', config.get('rate'), 1.5)
await config.load()
eq('config 重新 load 保留', config.get('rate'), 1.5)

await history.load()
history.record({ id: 11, name: '历史歌', artist: '某人' })
await new Promise((r) => setTimeout(r, 150))
eq('history 落库后可读', history.list().length, 1)

await session.save({ song: { id: 11 }, queue: [{ id: 11 }], index: 0, positionMs: 5000, playing: false })
await new Promise((r) => setTimeout(r, 200))
const back = await session.load()
eq('session 快照可读', back && back.positionMs, 5000)

console.log('\n7) 库文件')
truthy('local_index.db 存在于 data 根', fs.existsSync(paths.dbFile()))
truthy('state.db 存在于 data 根', fs.existsSync(paths.stateDbFile()))
{
  const raw = new DatabaseSync(paths.dbFile())
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
  raw.close()
  for (const t of ['album', 'artist', 'playlist', 'playlist_track', 'track', 'track_artist']) {
    truthy('索引库表存在：' + t, tables.includes(t))
  }

  for (const t of ['kv', 'track_meta', 'track_lyric']) {
    truthy('索引库里没有 ' + t, !tables.includes(t))
  }
}
{
  const raw = new DatabaseSync(paths.stateDbFile())
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
  raw.close()
  for (const t of ['kv', 'track_meta', 'track_lyric']) {
    truthy('状态库表存在：' + t, tables.includes(t))
  }
  for (const t of ['album', 'artist', 'track', 'track_artist', 'playlist', 'playlist_track']) {
    truthy('状态库里没有 ' + t, !tables.includes(t))
  }
}

console.log('\n' + '='.repeat(60))
if (failures.length) {
  console.log('失败 ' + failures.length + ' 项 / 通过 ' + pass + ' 项')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('全部通过（' + pass + ' 项）')
}
console.log('沙箱保留在 ' + sandbox + '（DSH_SELFTEST_TRACE=1 可见执行的 shell 命令）')
