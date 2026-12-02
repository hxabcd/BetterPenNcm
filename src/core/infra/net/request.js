
// 网络传输层 —— 业务请求的唯一出口，能力来自原生桥的 Fetch 命名空间（libcurl 内核）：
//   const f = await getFetch()
//   await f.request({url, method, headers, data, timeout}) -> {status, headers, body}
//     - 原始 body 走 data 字段（body / params / form / raw 均无效）
//   await f.download({url, outPath, headers, timeout})     -> {status, raw}，返回即完整
//   headers 两侧都是对象；响应头的同名多值（set-cookie）由 bridge.js 折叠成数组
// 边界：响应体是文本（JSON / HTML 够用）；图片 / 音频 / protobuf 一律走 download。
// Cookie：curl 内核未开 cookie 引擎，收发都靠 net/cookies.js 手工维护 ——
// 发请求前注入 Cookie 头，收响应后吸收 set-cookie
import { getFetch, NO_BRIDGE } from '../../platform/bridge.js'
import { load as loadCookies, header as cookieHeader, absorbHeaders } from './cookies.js'
import { reportNet } from './status.js'

let httpReady = null

/** Fetch 句柄（http 形状）；桥缺失时 resolve null，且不反复 import */
function getHttp() {
  if (!httpReady) httpReady = getFetch()
  return httpReady
}

/** 取通道，缺失就抛统一文案；调用方不必自己判 null */
async function chan() {
  const h = await getHttp()
  if (!h) throw new Error(NO_BRIDGE)
  return h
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
  const h = await chan()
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
// ⚠ 判定成败看返回的 status（>0）与文件大小；桥的 download 返回时文件已完整落盘
// ⚠ 故意不上报网络状态：封面下载量大、单个 CDN 节点抽风是常态，一次抽风不该把全应用翻成离线
//  （记账只由 API 请求驱动，见 status.js）
export async function download(opts) {
  const h = await chan()
  const headers = await buildHeaders(opts.headers)
  const r = await h.download({
    url: opts.url,
    outPath: opts.outPath,
    headers: headers,
    timeout: opts.timeout || 60000
  })
  return { status: (r && (r.status || r.statusCode)) || 0, raw: r }
}
