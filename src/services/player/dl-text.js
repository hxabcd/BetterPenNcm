// 媒体源层（拆分自 download.js）：下载相关的文案、签名与空间预检（纯函数）。
import { currentQuality, qualityInfo, nominalBr } from './quality.js'
import { touchPlayMeta, freeBytes, SPACE_RESERVE_BYTES } from './cache.js'
import { fmtSize } from '../../core/infra/format.js'

// 粗估一批歌按「下载档」的总体积（下载前空间预检用）：Σ 档位名义码率/8 × 时长（时长缺失按 4 分钟估）。
// ⚠ 纯估算：无损档名义 999k、Hi-Res 名义 2400k，都高于真实码率 → 偏大；宁可少下一批，也不要把盘写满
export function estimateBytes(songs, qualityKey) {
  const br = nominalBr(qualityKey || currentQuality('down'))
  let ms = 0
  const list = songs || []
  for (let i = 0; i < list.length; i++) ms += (list[i] && list[i].durationMs) || 240000
  return Math.round((br / 8) * (ms / 1000))
}
// 记一次「这首歌被播放了」——「缓存上限」LRU 的排序键，满了先淘汰最久没播的。只更新**已存在**的缓存条目
// （还没缓存完的等写入时给初值），写盘 400ms 合并。下载目录（music/）的歌曲不进这张表，
// 所以**手动下载的不受缓存滚动影响**
export const touchPlayCache = touchPlayMeta

export function dlText(d) {
  if (!d || !d.active) return ''
  if (d.stopping) return '正在停止下载…'
  const k = d.done + d.failed + (d.cancelled || 0)
  const cur = k < d.total ? k + 1 : k
  return '下载中 ' + cur + '/' + d.total + (d.pct ? ' · ' + d.pct + '%' : '')
}

export function startText(n) {
  return '开始下载 ' + n + ' 首（' + qualityInfo(currentQuality('down')).label + '）'
}

export function resultText(r) {
  if (!r) return '下载结束'
  if (r.space && r.space.tight) return spaceText(r.space)
  if (!r.ok && !r.failed && r.cancelled) return '下载已停止'
  if (!r.ok && !r.failed && !r.skipped) return '没有可下载的内容'
  return '成功下载 ' + (r.ok || 0) + ' 首（' + (r.failed || 0) + ' 首失败）'
}

/* 空间预检：est = 这批歌按「下载档」的估算体积；free = 剩余空间（0 = 读不到 df），
 * usable = 扣掉系统预留后还能给下载用的空间（-1 = 读不到 df），tight = 放不下。
 * 读不到空间时恒不 tight —— 量不到不等于没空间，不能因此一律禁止下载。
 * ⚠ 只该传「真要下的歌」：调用方先判重，把已在本地的剔除，否则整库选一遍永远判不足 */
export async function spaceCheck(songs, qualityKey) {
  const est = estimateBytes(songs, qualityKey)
  let free = 0
  try {
    free = await freeBytes()
  } catch (e) {
    free = 0
  }
  const usable = free > 0 ? Math.max(free - SPACE_RESERVE_BYTES, 0) : -1
  return { est: est, free: free, usable: usable, tight: usable >= 0 && est > usable }
}

// 空间不足的提示句（下载引擎的 error 与各页 toast 共用这一句）。
// 需求里把系统预留算进去、可用给原始剩余空间 —— 两个数都是用户能在存储管理页对上的口径
export function spaceText(sp) {
  if (!sp || !sp.tight) return ''
  return '空间不足：需约 ' + fmtSize(sp.est + SPACE_RESERVE_BYTES) +
    '（含系统预留 ' + fmtSize(SPACE_RESERVE_BYTES) + '），可用 ' + fmtSize(sp.free)
}

// 下载活动快照的签名（判重用）：快照 ~400ms 一发，页面不判重就是持续重渲染（平台坑）；
// 字段口径 = 页面显示的全部来源：active/total/三态计数/stopping/pct
export function dlSig(d) {
  d = d || {}
  return (d.active ? 1 : 0) + '|' + d.total + '|' +
    (d.done + d.failed + (d.cancelled || 0)) + '|' + (d.stopping ? 1 : 0) + '|' + d.pct
}
