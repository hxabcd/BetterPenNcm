
// 网络传输层 —— 业务请求唯一直接使用运行时 http 模块的地方。运行时实测结论：
//   const http = await import('http')            // 内建模块，curl 内核
//   await http.request({url, method, headers, data, timeout}) -> {status, headers, body}
//     - 原始 body 用 data 字段（body/params/form/raw 均无效，实测空体）
//   await http.postFormData({url, data:{...}})   -> 表单（multipart）
//   await http.download({url, outPath})          -> 文件落盘（实测 149KB 图片成功）
// 实测边界（S7，2026-10-17）：
//   - request 的响应体按 C 字符串返回，遇到第一个 NUL 就截断 → 只用于文本/JSON；
//     图片/音频/protobuf 用 download 或 curl（`AB\0CD` 只回 `AB`，MP3 只回 `ID3`）
//   - download 返回时文件可能还剩最后一块未 flush → 读 size 前等 100ms 或轮询到稳定
// Cookie：curl 内核未开 cookie 引擎，收发都靠 net/cookies.js 手工维护 ——
// 发请求前注入 Cookie 头，收响应后吸收 set-cookie
import { load as loadCookies, header as cookieHeader, absorbHeaders } from './cookies.js'
import { reportNet } from './status.js'

let httpReady = null
// 通道来源：'bare'（平台 http 裸模块）/ 'bridge'（bpnnet 的 libcurl）/ null（都没有）
let viaTag = null

// http 模块句柄。X3S / X5 没有 http 裸模块 → 回退到原生桥 bridgeHttp()
// （libcurl + 收响应头，Cookie 会话可维护）；S7 行为不变
function getHttp() {
  if (!httpReady) httpReady = loadHttp()
  return httpReady
}

async function loadHttp() {
  try {
    const m = await import('http')
    const mod = (m && m.default) || m
    if (mod && typeof mod.request === 'function') {
      viaTag = 'bare'
      return mod
    }
  } catch (e) {}
  try {
    const b = await import('../../platform/bridge.js')
    const bh = await b.bridgeHttp()
    if (bh) viaTag = 'bridge'
    return bh
  } catch (e) {
    return null
  }
}

/** 网络走的是哪条通道（'bare' / 'bridge' / null）；会触发一次探测 */
export async function httpVia() {
  await getHttp()
  return viaTag
}

// 「这台机器根本没有网络通道」—— 不是网络故障，别让引擎原文（cannot read request of null）
// 冒到界面上：那句话只说明 h 是 null，看不出缺的是 http 裸模块还是 bpnnet
export const NO_HTTP_TEXT = '本机型缺少网络能力'
const NO_HTTP_MSG = NO_HTTP_TEXT + '：http 裸模块与 bpnnet 均不可用'

function noHttp() {
  const e = new Error(NO_HTTP_MSG)
  e.code = 'NO_HTTP'
  return e
}

/**
 * 这个错误是不是「本机型没有网络通道」。**主判据是 code**；文本兜底只兜「错误被重新包过一层」
 * 的路径（包装后的对象只剩 message，code 丢了）。
 */
export function isNoHttp(e) {
  if (!e) return false
  if (e.code === 'NO_HTTP') return true
  return String(e.message || e).indexOf(NO_HTTP_TEXT) >= 0
}

// 合并业务 headers 与 Cookie 头（显式传了 Cookie 就不覆盖）
async function buildHeaders(extra) {
  await loadCookies()
  const h = Object.assign({}, extra || {})
  const ck = cookieHeader()
  if (ck && !h.Cookie && !h.cookie) h.Cookie = ck
  return h
}

// 通用请求；opts: {url, method, headers, data, timeout, raw}。raw=true 时额外返回原始响应对象（排查用）
export async function request(opts) {
  const h = await getHttp()
  // 通道全缺时先翻译：不记账（缺通道不是网络状态），也不把 null 原样交给引擎去炸
  if (!h) throw noHttp()
  const headers = await buildHeaders(opts.headers)
  let r
  try {
    r = await h.request({
      url: opts.url,
      method: opts.method || 'GET',
      headers: headers,
      data: opts.data,
      timeout: opts.timeout || 12000
    })
  } catch (e) {
    reportNet(false) // 兜底记账：仅当系统 API（global.isOnline）不可用时才生效
    throw e
  }
  const status = (r && (r.status || r.statusCode)) || 0
  reportNet(status > 0) // 摸到服务器就算在线（401/500 也是在线）
  const rh = (r && r.headers) || {}
  await absorbHeaders(rh) // 有 set-cookie 就收下（失败静默）
  return {
    status: status,
    headers: rh,
    body: (r && r.body) || '',
    raw: opts.raw ? r : undefined
  }
}

// 表单编码：application/x-www-form-urlencoded。undefined / null 的字段跳过（不发空值）。
export function formBody(payload) {
  const keys = Object.keys(payload || {})
  const parts = []
  for (let i = 0; i < keys.length; i++) {
    const v = payload[keys[i]]
    if (v === undefined || v === null) continue
    parts.push(encodeURIComponent(keys[i]) + '=' + encodeURIComponent(String(v)))
  }
  return parts.join('&')
}

// 明文表单 POST。url 原样使用（不把 /api/ 换成 /weapi/）。
// opts: {headers, timeout}；返回 {status, headers, body}，不解析 JSON。
// 与 services/ncm/wecurl.js 的 postForm 同名但不同层：那个走系统 curl、返回 {status, json, …}。
export async function postForm(url, payload, opts) {
  const o = opts || {}
  const headers = Object.assign({}, o.headers || {})
  headers['Content-Type'] = 'application/x-www-form-urlencoded'
  const r = await request({
    url: url,
    method: 'POST',
    headers: headers,
    data: formBody(payload),
    timeout: o.timeout || 12000
  })
  return { status: r.status, headers: r.headers, body: r.body }
}

// 下载到本地文件；opts: {url, outPath, headers, timeout}
// ⚠ 返回时文件可能尚未完全 flush（实测 1KB 首查 0、4KB=0、1MB 少 4096，100ms 后完整）：
//  调用方读 size/校验前应先等 100ms 或轮询到稳定，别把正常文件误判成失败。
// ⚠ 故意不上报网络状态：封面下载量大、单个 CDN 节点抽风是常态，一次抽风不该把全应用翻成离线
//  （记账只由 API 请求驱动，见 status.js）
export async function download(opts) {
  const h = await getHttp()
  if (!h) throw noHttp()
  const headers = await buildHeaders(opts.headers)
  const r = await h.download({
    url: opts.url,
    outPath: opts.outPath,
    headers: headers,
    timeout: opts.timeout || 60000
  })
  return { status: (r && (r.status || r.statusCode)) || 0, raw: r }
}
