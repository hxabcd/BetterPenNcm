// 机型能力矩阵 —— 换一台没见过的笔时，第一件要看的东西。
// 只做两件事：读各入口自己的通道结论（不另建探测口径，同一能力不许有两个真相），
// 把结论压成一行。三档，**说的是「我们已知的通道」，不是「这台机器有什么」**：
//   ok       = 某条已知通道可用
//   degraded = 能用，但要额外条件（无 CA → curl 补 -k；env 读不到 → 退回 S7 基准）
//   missing  = **已知通道全探不到**。这不等于机器没有这个能力 —— 更常见的是它把能力
//              以别的形状提供（例如 `$falcon.jsapi.http.*` 只回 body、不暴露响应头），
//              所以矩阵里单独有 jsapi 一项：它回答「是不是我们的调用方式不对」。
//
// ⚠ 本文件在 platform 层、**不 import services**：音频（soundPlayer）的能力在
// services/player/sound.js 的 probeAudio()，由探针页直接调（platform → services 是反向依赖，
// 见 scripts/verify/check7_layers.py）。同理 bpnnet 模块名的 import 宿在 bridge.js。
//
// 探测会 fork 一次（exec 的 has('curl')），所以只在启动与探针页各调用一次，结果缓存。

import { bridge, bridgeBuild } from './bridge.js'
import { fsVia } from './fsutil.js'
import { procVia, has } from './exec.js'
import { dbReady } from './db.js'
import { curlTlsFlag } from './curl.js'
import { screenSize, isNarrow } from './viewport.js'
import { httpVia } from '../infra/net/request.js'

/** 一行的字段顺序（与 docs 里的示例一致，便于逐字比对） */
const ORDER = ['http', 'fs', 'exec', 'sqlite', 'curl', 'ca', 'viewport', 'jsapi', 'bpnnet']

/** 我们要看的那几族：裸模块缺了但 jsapi 里有同名前缀，就是「调用方式不同」而不是「缺能力」 */
const JSAPI_FAMILIES = ['http', 'fs', 'process', 'sqlite3', 'storage', 'soundPlayer']

let pending = null

function mk(state, via, why) {
  // 原因串会拼进一行 `[caps]`：换行会把那行折开（本次要修的正是「读不出一行结论」）
  return { state: state, via: via || '', why: String(why || '').replace(/\s+/g, ' ') }
}

// 每项独立兜底：一条挂掉不该把整行结论带走 —— bring-up 时最有用的信息恰恰是「哪条挂了」
async function one(fn) {
  try {
    return await fn()
  } catch (e) {
    return mk('missing', '', (e && e.message) || String(e))
  }
}

async function detect() {
  const out = {}

  out.http = await one(async function () {
    const v = await httpVia()
    return v ? mk('ok', v) : mk('missing', '', '已知通道均不可用')
  })

  out.fs = await one(async function () {
    const v = await fsVia()
    return v ? mk('ok', v) : mk('missing', '', '已知通道均不可用')
  })

  out.exec = await one(async function () {
    const v = await procVia()
    return v ? mk('ok', v) : mk('missing', '', '已知通道均不可用')
  })

  out.sqlite = await one(async function () {
    return (await dbReady()) ? mk('ok') : mk('missing', '', '原生模块打不开')
  })

  out.curl = await one(async function () {
    return (await has('curl')) ? mk('ok') : mk('missing', '', 'PATH 无 curl')
  })

  // 无 CA bundle 不是错误：curl.js 会补 -k，所以是 degraded 而不是 missing
  out.ca = await one(async function () {
    const flag = await curlTlsFlag()
    return flag ? mk('degraded', flag.trim()) : mk('ok')
  })

  out.viewport = await one(async function () {
    const s = screenSize()
    // src=fallback 意味着 $falcon.env 的宽高字段名对不上：800 宽的机器会按 1020 排四列
    // （右沿溢出被裁），这是换机型时第二要看的比特
    return mk(s.src === 'env' ? 'ok' : 'degraded', s.w + 'x' + s.h, 'src=' + s.src)
  })

  // 「能力可能还在，只是形状不同」：$falcon.jsapi 是点号展平的 API 表（编译期把
  // import '$jsapi/x' 换成 $falcon.jsapi['x']），X3S/X5 的 http.* 就在这里，只是不暴露响应头。
  // 所以这一项只报**有哪些族**，不下「有没有能力」的判决。
  out.jsapi = await one(async function () {
    const j = jsapiTable()
    if (!j) return mk('missing', '', '无 $falcon.jsapi 表')
    const found = []
    for (let i = 0; i < JSAPI_FAMILIES.length; i++) {
      const fam = JSAPI_FAMILIES[i]
      let n = 0
      for (const k in j) {
        // 表里的键是 'http.request' 这种点号路径；比较区分大小写（soundPlayer 就是驼峰）
        if (k === fam || k.indexOf(fam + '.') === 0) n++
      }
      if (n) found.push(fam + ':' + n)
    }
    return found.length ? mk('ok', found.join(',')) : mk('missing', '', '无相关族')
  })

  out.bpnnet = await one(async function () {
    const b = await bridge()
    if (!b) return mk('missing', '', '未加载')
    return mk('ok', (await bridgeBuild()) || 'unversioned')
  })

  return out
}

/** $falcon.jsapi 表；拿不到给 null（它不是模块，只能直接读全局） */
function jsapiTable() {
  try {
    /* global $falcon */
    const j = $falcon && $falcon.jsapi
    return j && typeof j === 'object' ? j : null
  } catch (e) {
    return null
  }
}

/** 探测一次（进程内缓存）。永不 reject：失败项各自记成 missing。 */
export function probe() {
  if (!pending) pending = detect()
  return pending
}

/** 矩阵 → 一行结论。探针页也用它，保证屏幕、日志、文档三处格式一致。
 *  缺口也带一句原因：只写 `http=missing` 说明不了「缺的是什么通道」。 */
export function summarize(m) {
  const parts = []
  for (let i = 0; i < ORDER.length; i++) {
    const k = ORDER[i]
    const it = (m && m[k]) || mk('missing')
    const tags = []
    if (it.via) tags.push(it.via)
    if (it.why) tags.push(it.why)
    parts.push(k + '=' + it.state + (tags.length ? '(' + tags.join(' ') + ')' : ''))
  }
  parts.push('narrow=' + (isNarrow() ? 1 : 0))
  return parts.join(' ')
}

/** 探测并压成一行（调用方一般只想要这个） */
export async function capsLine() {
  return summarize(await probe())
}

/**
 * 本机型**没有**网络通道（true）。
 * 页面在「系统说离线」的短路分支里也要用它：缺通道的机器同样会被 `isOffline()` 判成离线，
 * 不区分就会继续显示「无网络」，把能力缺口说成网络问题。
 */
export async function httpMissing() {
  const m = await probe()
  return !m.http || m.http.state !== 'ok'
}

/** 缺口的名字列表（给页面文案/验收矩阵用；空数组 = 没有缺口） */
export function gaps(m) {
  const out = []
  for (let i = 0; i < ORDER.length; i++) {
    const it = (m && m[ORDER[i]]) || mk('missing')
    if (it.state !== 'ok') out.push(ORDER[i])
  }
  return out
}
