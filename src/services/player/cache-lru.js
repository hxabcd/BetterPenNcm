import * as media from '../../services/player/media.js'
import { trackDir } from '../../core/infra/paths.js'
import { log } from '../../core/infra/log.js'
import config, { DEFAULTS } from '../../core/infra/config.js'
import { fileExists } from '../../core/platform/fsutil.js'
import { pcMeta, dropPlayMeta } from './cache-meta.js'
import { freeBytes, SPACE_RESERVE_BYTES } from './cache-scan.js'

// 缓存上限（MB）；0 = 不限。设置页写 config.cacheLimitMb。
// 0 是合法值，所以只把「未设置 / 非法」回落成默认（DEFAULTS），不能用 `|| 0` 兜 —— 那会把默认混成不限。
export function cacheLimitMb() {
  const raw = Number(config.get('cacheLimitMb'))
  const mb = isNaN(raw) ? DEFAULTS.cacheLimitMb : raw
  return mb > 0 ? mb : 0
}

// 缓存上限（字节）；0 = 不限
export function cacheLimitBytes() {
  return Math.round(cacheLimitMb() * 1048576)
}

// 保护名单钩子：player.js 注册，返回「正在播放 / 不能被回收」的 id 数组（多注册者共存；同一函数重复注册忽略并记日志）
const protectHooks = []
export function setCacheProtectHook(fn) {
  if (typeof fn !== 'function') return
  for (let i = 0; i < protectHooks.length; i++) {
    if (protectHooks[i] === fn) {
      log('cache', 'setCacheProtectHook 重复注册（同名函数），已忽略')
      return
    }
  }
  protectHooks.push(fn)
}

// 汇总所有注册者交出的保护名单（去重后的 id 字符串数组）
function collectProtected() {
  const out = []
  const seen = {}
  for (let i = 0; i < protectHooks.length; i++) {
    let ids = []
    try {
      ids = protectHooks[i]() || []
    } catch (e) {
      ids = []
    }
    for (let j = 0; j < ids.length; j++) {
      const k = String(ids[j])
      if (k && !seen[k]) {
        seen[k] = 1
        out.push(k)
      }
    }
  }
  return out
}

// 扫缓存通道（**按目录**：一个 id 一份，两种扩展名合并成一条）。
// 走 media.listTracks（原生 readdir + stat，不 fork；thumbs/ 等非数字目录自动跳过）。返回 [{id, size, mtime, meta}]
async function scanPlayCache() {
  const list = await media.listTracks('cache')
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (!(list[i].size > 0)) continue
    out.push({
      id: list[i].id,
      size: list[i].size,
      mtime: list[i].mtime || 0,
      meta: list[i].meta
    })
  }
  return out
}

// 执行「缓存上限」滚动（LRU），外加一条**剩余空间底线**：
//   ① 总量超出上限时，从最久没被播放的开始删，直到落到上限以内；
//   ② 磁盘剩余低于系统预留（SPACE_RESERVE_BYTES）时接着按同一顺序删，直到回到线上 ——
//      缓存随时可重建，盘被写满会连带系统服务一起坏。df 读不到（0）时跳过 ②。
// 排序键：track_meta 的 u（最近一次播放）→ t（写入时间）→ 目录 mtime（兜底，处理「元数据丢了但文件还在」的老条目）。
// 删一首 = 删整个 <id>/ 目录（音频 + cover.jpg 一起走；track_meta 行由 media.dropTrackDir 同删）。
// 保护：player.js 通过 setCacheProtectHook 交出正在播放的 id，**绝不删在放的那首**。
// 调用时机：写播放缓存**之前**（先腾地方，别写到一半满盘）与写完之后、设置页改了「缓存上限」之后；页面不直接调。
export async function enforceCacheLimit() {
  const limit = cacheLimitBytes()
  const items = await scanPlayCache()
  const keep = collectProtected()
  let total = 0
  for (let i = 0; i < items.length; i++) {
    const meta = items[i].meta || (await pcMeta.warm(items[i].id)) || null
    items[i].at = (meta && (meta.u || meta.t)) || items[i].mtime || 0
    total += items[i].size
  }

  // 旧 → 新
  items.sort(function (a, b) {
    return a.at - b.at
  })

  let removed = 0
  let freed = 0
  const gone = []
  const isProtected = function (it) {
    for (let j = 0; j < keep.length; j++) {
      if (keep[j] && String(keep[j]) === it.id) return true
    }
    return false
  }
  const drop = async function (it) {
    if (it.dropped) return false
    it.dropped = true
    await media.dropTrackDir(it.id, 'cache')

    // 目录真没了才算删成功（删不掉就跳过，别把统计数对错）
    if (await fileExists(trackDir(it.id, 'cache'))) return false
    total -= it.size
    freed += it.size
    removed++
    gone.push(it.id)
    await dropPlayMeta(it.id)
    return true
  }

  // ① 缓存上限
  for (let i = 0; limit && i < items.length && total > limit; i++) {
    if (isProtected(items[i])) continue
    await drop(items[i])
  }

  // ② 剩余空间底线：df 只读一次，删掉的体积直接加回去
  let free = 0
  try {
    free = await freeBytes()
  } catch (e) {
    free = 0
  }
  if (free > 0 && free < SPACE_RESERVE_BYTES) {
    for (let i = 0; i < items.length && free < SPACE_RESERVE_BYTES; i++) {
      if (isProtected(items[i])) continue
      if (await drop(items[i])) free += items[i].size
    }
  }

  if (removed) {
    log('cache', '缓存滚动：删 ' + removed + ' 首 / 释放 ' + Math.round(freed / 1048576) +
      'MB → 现 ' + Math.round(total / 1048576) + 'MB（上限 ' +
      (limit ? Math.round(limit / 1048576) + 'MB' : '不限') +
      (free > 0 ? '，剩余 ' + Math.round(free / 1048576) + 'MB' : '') + '）')
  }
  return { ok: true, removed: removed, freed: freed, total: total, limit: limit, ids: gone }
}
