
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeFakeBridge } from './lib/fakebridge.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
let pass = 0
const fail = []
const ok = (n) => { pass++; console.log('  ✓ ' + n) }
const bad = (n, d) => { fail.push(n + (d ? ' — ' + d : '')); console.log('  ✗ ' + n + (d ? ' — ' + d : '')) }
const eq = (n, g, w) => (JSON.stringify(g) === JSON.stringify(w) ? ok(n) : bad(n, 'got=' + JSON.stringify(g) + ' want=' + JSON.stringify(w)))
const truthy = (n, v) => (v ? ok(n) : bad(n, 'falsy'))
const slash = (p) => String(p).replace(/\\/g, '/')

async function prepareTree(sandbox) {
  const dstRoot = path.join(sandbox, 'src')
  for (const axis of ['core', 'ui', 'services']) await fsp.cp(path.join(ROOT, 'src', axis), path.join(dstRoot, axis), { recursive: true })
  return dstRoot
}

async function main() {
  const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'bpn-media-'))
  const dataDir = slash(path.join(sandbox, 'data'))
  await fsp.mkdir(dataDir, { recursive: true })
  globalThis.$dataDir = dataDir
  // 假原生桥（bridge.js 的 load() 优先取这里，不走 import）
  globalThis.__bridge_mod = makeFakeBridge({ shDir: path.join(sandbox, '_sh') }).mod

  const srcDst = await prepareTree(sandbox)

  // logconfig.generated.js 是构建生成物（不进仓库、本地也常缺）→ 造一个空的顶上
  const logCfg = path.join(srcDst, 'core/infra/logconfig.generated.js')
  if (!fs.existsSync(logCfg)) await fsp.writeFile(logCfg, "export const LOG_SRV = ''\n")
  const load = (rel) => import(pathToFileURL(path.join(srcDst, rel)).href)
  const paths = await load('core/infra/paths.js')
  const media = await load('services/player/media.js')
  const cache = await load('services/player/cache.js')

  console.log('\n1) 枚举只认真实的曲目目录')

  // 造两首下载 + 一首缓存 + thumbs 目录（thumbs 不能被当成曲目）
  for (const id of ['101', '102']) {
    await media.ensureTrackDir(id, 'download')
    await fsp.writeFile(paths.trackFile(id, 'mp3', 'download'), Buffer.alloc(50000))
    await media.writeMeta(id, 'download', { n: '歌' + id, a: '歌手', b: 320, y: 'mp3', q: 'exhigh', d: 200000 })
    await fsp.writeFile(paths.trackCover(id, 'download'), Buffer.alloc(3000))
  }
  await media.ensureTrackDir('201', 'cache')
  await fsp.writeFile(paths.trackFile('201', 'flac', 'cache'), Buffer.alloc(60000))
  await media.writeMeta('201', 'cache', { n: '缓存歌', u: 123 })
  await fsp.mkdir(paths.thumbsDir(), { recursive: true })
  await fsp.writeFile(paths.thumbsDir() + '/999@60.jpg', Buffer.alloc(500))

  const dl = await media.listTracks('download')
  eq('下载目录只列出曲目（不含 thumbs）', dl.map(x => x.id).sort(), ['101', '102'])
  truthy('每条带 ext/size/meta', dl.every(x => x.ext === 'mp3' && x.size === 50000 && x.meta && x.meta.n))
  const pc = await media.listTracks('cache')
  eq('缓存目录只列出曲目', pc.map(x => x.id), ['201'])
  eq('缓存曲目的容器是 flac', pc[0].ext, 'flac')

  console.log('\n2) 统计与清理')
  const st = await cache.stats()
  truthy('stats 下载计数=2', st.songs.count === 2)
  truthy('stats 缓存计数=1', st.cache.count === 1)
  const cleared = await cache.clearPlayCache()
  const after = await media.listTracks('cache')
  eq('清缓存后目录为空', after.length, 0)
  truthy('清缓存不动下载', (await media.listTracks('download')).length === 2)

  console.log('\n3) 删一首 = 删整个目录（封面/元数据连坐；歌词在 track_lyric 表）')
  await media.writeLyrics('101', { lrc: '[00:01.00]x' })
  truthy('歌词落了 track_lyric 表', await media.readLyrics('101') != null)
  truthy('删前封面在', await media.hasCover('101', 'download'))
  await media.dropTrackDir('101', 'download')
  eq('删后目录没了', await media.hasTrackDir('101', 'download'), false)
  truthy('删后音频/封面/元数据全没',
    !fs.existsSync(paths.trackFile('101', 'mp3', 'download')) &&
    !fs.existsSync(paths.trackCover('101', 'download')) &&
    !(await media.readMeta('101', 'download')))
  await media.dropLyrics('101')

  console.log('\n4) 元数据合并写保住了归属字段')
  await media.writeMeta('102', 'download', { n: '歌102', plus: 1 })
  await media.patchMeta('102', 'download', { origin: 2 })
  const m2 = await media.readMeta('102', 'download')
  truthy('patch 不擦掉原有字段', m2 && m2.n === '歌102' && m2.origin === 2)

  console.log('\n' + '='.repeat(56))
  // 收尾清沙箱：sqlite 长连接没关时 Windows 删不掉（EBUSY），清理失败不影响任何断言结论
  const cleanup = () => fsp.rm(sandbox, { recursive: true, force: true }).catch(() => {})
  if (fail.length) {
    console.log('结果：' + pass + ' 通过，' + fail.length + ' 失败')
    fail.forEach(f => console.log('  ✗ ' + f))
    await cleanup()
    process.exit(1)
  }
  console.log('结果：全部 ' + pass + ' 项通过')
  await cleanup()
}

main().catch(function (e) { console.error('自检异常：', e); process.exit(1) })
