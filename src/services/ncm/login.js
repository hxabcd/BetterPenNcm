

// 网易云登录。扫码走 legacy 明文 /api/login/qrcode 下的 unikey 与 client/login，
// 验证码 / 密码 / 资料走 weapi：
//   1) POST /api/login/qrcode/unikey        type=1        -> {unikey}
//   2) 二维码内容 = https://music.163.com/login?codekey=<unikey>
//   3) POST /api/login/qrcode/client/login  key&type=1    -> 轮询
//      code 801 等待扫码 / 802 已扫码待确认 / 803 授权成功 / 800 二维码过期
//      8821 = 安全环境风控（redirectUrl 指向 igame 的无安全环境页）
//   4) 803 的 MUSIC_U 是服务端用 Set-Cookie 下发的：curl 通道由 -c 落进 Netscape jar，
//      再由 absorbJar() 并回 cookies.js（curl 通道不把响应头交回 JS，headers 恒为 {}）；
//      响应体里的 cookie 字段作为兜底
//   5) POST /weapi/w/nuser/account/get      {}            -> {profile:{nickname,...}}
// 明文扫码可用：2026-11-29 PC 实测 unikey 回 code=200 并下发 NMTID、client/login 回 801；
// 同日 X3S 真机实测：这条通道 + CLIENT_ID 走完扫码登录（手机确认授权后登录成功）。
// 参考实现 jwbb903/NetEaseMusic 的扫码也走这两个 legacy 接口（口径出处与核对范围见 wecurl.js 顶部）。
// 「8821 只出现在 802→803 确认那一刻」出自 issue #9 的真机结论，本轮没有复现过 8821（PC 只到 801）。
// 扫码通道不发 jar：未登录时 Cookie 头只有本客户端身份串，见 qrCookie()。
import { weapiPost } from './weapi.js'
import { md5Hex } from './crypto.js'
import * as wecurl from './wecurl.js'
import { postForm } from '../../core/infra/net/request.js'
import {
  absorbHeaders,
  absorbCookieString,
  has,
  clear as clearCookies,
  save,
  header as cookieHeader,
  names as cookieNames
} from '../../core/infra/net/cookies.js'
import { invalidateUserPlaylists } from './playlist.js'
import { invalidateDaily } from './recommend.js'
import config from '../../core/infra/config.js'
import { log, brief } from '../../core/infra/log.js'
import { rmQuiet } from '../../core/platform/fsutil.js'
import { wecurlJarFile } from '../../core/infra/paths.js'

const BASE = 'https://music.163.com'

// 8821 = 安全环境风控：「请切换其他登录方式或升级新版本再试」
export const CODE = {
  EXPIRED: 800,
  WAITING: 801,
  SCANNED: 802,
  OK: 803,
  RISKY: 8821 
}

// weapi 通道（验证码 / 密码 / 资料）：优先系统 curl（真 cookie jar，能回收 Set-Cookie）；
// curl 不可用时回退内建 http。
async function loginPost(path, payload, opts) {
  const r = await wecurl.post(path, payload, opts)
  if (r) return r
  return weapiPost(path, payload, opts)
}

// 扫码通道：legacy 明文表单，URL 保持 /api/。优先系统 curl，不可用时回退内建 http。
// 返回值里的 channel = 实际出网口（curl / http），供 8821 日志定性。
async function qrPost(path, payload, opts) {
  const o = opts || {}
  const r = await wecurl.postForm(path, payload, o)
  if (r) {
    r.channel = 'curl'
    return r
  }
  // 兜底通道也得带 UA / Referer：参考实现源码注明 legacy 接口对移动端 UA 回 code:-460；
  // 8821 日志里的 UA 必须是实发值，否则通道=http 时那行会报一个本次请求根本没发的 UA。
  const headers = Object.assign({}, o.headers || {})
  headers['User-Agent'] = wecurl.UA
  headers.Referer = BASE + '/'
  if (o.cookie) headers.Cookie = o.cookie
  const h = await postForm(BASE + path, payload, { headers: headers, timeout: o.timeout })
  let json = null
  try {
    json = JSON.parse(h.body)
  } catch (e) {
    log('login', (o.tag || '') + ' 响应非 JSON: ' + brief(h.body, 160))
  }
  if (o.tag) {
    log('login', (o.tag || '') + ' url=' + BASE + path + ' http=' + h.status + ' code=' + (json && json.code) +
      ' 体=' + brief(json || h.body, 200))
  }
  return { status: h.status, json: json, body: h.body, headers: h.headers, jarCookies: 0, channel: 'http' }
}

// 扫码请求的 Cookie 头：未登录只发身份串（与参考实现一致），登录后发完整 jar 头。
function qrCookie() {
  return has('MUSIC_U') ? cookieHeader() : wecurl.CLIENT_ID
}

// 8821 日志用：未登录时发的是身份串（不是凭据），可原样打印；登录后只打 jar 里的名称。
function cookieShape(ck) {
  return has('MUSIC_U') ? '<jar: ' + cookieNames().join(',') + '>' : ck
}

// 会话引导：登录前先让服务端下发匿名 cookie（NMTID 等）。只做一次；失败不致命（日志会写明）。
// 现在只有验证码通道（weapi）调用它；扫码通道不发 jar，引导出来的 cookie 不会被发出去。
let primed = false
export async function primeSession() {
  if (primed) return
  primed = true
  const n = await wecurl.prime()
  log('login', '会话引导: ' + (n > 0 ? '拿到 ' + n + ' 项匿名 cookie' : '未拿到匿名 cookie（curl 通道不可用？）'))
}

// 把当前会话写进 SQLite（kv 表的 ncm_cookies 行）。登录成功后必须立刻落盘，否则重启就丢、
// 每次启动都得重新扫码 —— 而反复扫码正是触发 8821 风控的温床。
export async function persistSession() {
  const s = cookieHeader()
  if (!s) return 0
  await save()
  log('login', '会话已写入本地库（kv: ncm_cookies）')
  return 1
}

export function qrContent(unikey) {
  return BASE + '/login?codekey=' + unikey
}

export async function createQr() {
  const r = await qrPost('/api/login/qrcode/unikey', { type: 1 }, { tag: 'unikey', cookie: qrCookie() })
  const j = r.json || {}
  const unikey = (j.data && j.data.unikey) || j.unikey || ''
  if (!unikey) throw new Error('无 unikey: ' + brief(j, 120))
  return { unikey: unikey, url: qrContent(unikey) }
}

// 第 3 步：轮询扫码状态。返回 {code, message, nickname, avatarUrl, userId, cookieCount}
export async function pollQr(unikey, opts) {
  const ck = qrCookie()
  const r = await qrPost('/api/login/qrcode/client/login', { key: unikey, type: 1 }, {
    tag: 'poll',
    raw: !!(opts && opts.raw),
    cookie: ck
  })
  const j = r.json || {}
  const code = j.code || r.status

  if (code === CODE.RISKY) {
    // NMTID 这一项说的是「本次发出的 Cookie 里有没有」：扫码通道未登录时只发身份串，
    // 所以它结构性为「无」—— 要看服务端此前有没有下发过，得看 jar（本行不承担这个）。
    log('login', '!! 命中安全环境风控 8821 通道=' + (r.channel || '?') +
      ' UA=' + wecurl.UA +
      ' Cookie=' + cookieShape(ck) +
      ' NMTID=' + (String(ck).indexOf('NMTID=') >= 0 ? '有' : '无') +
      ' message=' + (j.message || '') +
      ' redirectUrl=' + (j.redirectUrl || ''))
  }

  if (code === CODE.OK) {

    // 三处来源同 applyLoginResponse：响应体 cookie / 响应头 Set-Cookie / curl jar 回收。
    // curl 通道的 headers 恒为 {}，所以真机上只有 jar 与 body 两项会命中。
    // http 兜底通道上，响应头里的 cookie 在 net/request.js 里已经并过一次，这里再并一次
    // （同值覆盖，无害；数字只算一次）。
    const n1 = j.cookie ? absorbCookieString(j.cookie) : 0
    const n2 = absorbHeaders(r.headers)
    const n3 = r.jarCookies || 0
    log('login', '803 通道=' + (r.channel || '?') + ' 收到 cookie ' + (n1 + n2 + n3) +
      ' 项（body=' + n1 + ' 头=' + n2 + ' jar=' + n3 + '）')
    if (!n1 && !n2 && !n3) {
      log('login', '!! 未取到 cookie. bodyKeys=' + brief(Object.keys(j), 160) +
        ' headerKeys=' + brief(Object.keys(r.headers || {}), 160))
    }
    await save()

    
    // 落一份到 cookie.txt：不落盘的话重启就得重新扫码，而反复扫码正是 8821 风控的温床
    await persistSession()

    // 换账号了：歌单缓存必须作废，否则首页/歌单页会显示上一个账号的歌单
    invalidateUserPlaylists()
    const p = await fetchProfile()
    return {
      code: code,
      message: j.message || '',
      nickname: (p && p.nickname) || j.nickname || '',
      avatarUrl: (p && p.avatarUrl) || j.avatarUrl || '',
      userId: (p && p.userId) || 0,
      cookieCount: n1 + n2 + n3
    }
  }

  return { code: code, message: j.message || '', nickname: j.nickname || '', avatarUrl: j.avatarUrl || '' }
}

export async function fetchProfile() {
  try {

    const r = await loginPost('/api/w/nuser/account/get', {}, { tag: 'account' })
    const j = r.json || {}
    const data = j.data || {}
    const p = data.profile || data.account || j.profile || j.account
    if (!p) {
      log('login', 'account/get 无 profile: ' + brief(j, 160))
      return null
    }
    const out = { nickname: p.nickname || '', avatarUrl: p.avatarUrl || '', userId: p.userId || 0 }
    await config.set('nickname', out.nickname)
    await config.set('avatarUrl', out.avatarUrl)
    await config.set('userId', out.userId)
    log('login', '已登录: ' + out.nickname + ' (uid=' + out.userId + ')')
    return out
  } catch (e) {
    log('login', '获取资料失败: ' + (e && e.message))
    return null
  }
}

export function loggedIn() {
  return has('MUSIC_U')
}

// 发送短信验证码。返回 {code, message}，200 = 已发送
// ⚠ 手机号字段名有分歧：MusicVault 用 cellphone，社区文档写 phone。真机实测只发 phone 会回
// code=400「参数错误」，所以先按 cellphone 发、失败再退 phone。
export async function sendCaptcha(phone) {
  await primeSession()
  let r = await loginPost('/api/sms/captcha/sent', { cellphone: phone, ctcode: 86 }, { tag: 'captcha' })
  let j = r.json || {}
  if ((j.code || 0) !== 200) {
    log('login', 'cellphone 字段被拒（' + (j.code || 0) + '），改用 phone 重试')
    r = await loginPost('/api/sms/captcha/sent', { phone: phone, ctcode: 86 }, { tag: 'captcha-retry' })
    j = r.json || {}
  }
  if ((j.code || 0) !== 200) {
    log('login', '验证码发送失败 code=' + (j.code || 0) + ' ' + (j.message || j.msg || ''))
  }
  return { code: j.code || 0, message: j.message || j.msg || '' }
}

// 登录响应收尾（验证码 / 密码两条路共用）：吸 cookie → 落 storage → 落 cookie.txt → 作废歌单缓存 → 取资料
async function applyLoginResponse(r, tag) {
  const j = r.json || {}
  const code = j.code || r.status
  if (code !== 200) {
    log('login', tag + '失败 code=' + code + ' ' + (j.message || j.msg || ''))
    return { code: code, message: j.message || j.msg || '', nickname: '', userId: 0, cookieCount: 0 }
  }

  

  

  // 登录态三处来源都要算：
  //   n1 响应体 cookie 字段（扫码 803 走这条）
  //   n2 响应头 Set-Cookie（内建 http 通道才有）
  //   n3 curl cookie jar 回收 —— **验证码/密码登录只走这条**（响应体没有 cookie 字段），
  //      漏掉它就会误报「登录成功但未取到 cookie」
  const n1 = j.cookie ? absorbCookieString(j.cookie) : 0
  const n2 = absorbHeaders(r.headers)
  const n3 = r.jarCookies || 0
  await save()
  await persistSession()
  invalidateUserPlaylists()
  const p = await fetchProfile()
  return {
    code: 200,
    message: '',
    nickname: (p && p.nickname) || '',
    userId: (p && p.userId) || 0,
    cookieCount: n1 + n2 + n3
  }
}

export async function loginByCaptcha(phone, captcha) {
  const r = await loginPost(
    '/api/login/cellphone',
    { phone: phone, captcha: captcha, countrycode: 86 },
    { tag: 'sms-login' }
  )
  return applyLoginResponse(r, '短信登录')
}

// 密码登录。返回 {code, message, nickname, userId, cookieCount}
// ⚠ password 字段要 md5 后的值（与 NeteaseCloudMusicApi 一致）。
// ⚠ 网易对密码登录有云盾验证，成功率低于短信验证码 —— 界面上要写清楚。
export async function loginByPassword(phone, password) {
  const r = await loginPost(
    '/api/login/cellphone',
    { phone: phone, countrycode: 86, password: md5Hex(password), rememberLogin: true },
    { tag: 'pwd-login' }
  )
  return applyLoginResponse(r, '密码登录')
}

export function cachedProfile() {
  return {
    nickname: config.get('nickname') || '',
    avatarUrl: config.get('avatarUrl') || '',
    userId: config.get('userId') || 0
  }
}

// 退出登录：清 cookie + 清资料 + 清 curl 的 cookie jar + 通知界面。
// 登录态就是 SQLite kv 表的 ncm_cookies 行（clearCookies 把它写成空），boot 每次启动 load()
// 读那一行，所以清空即真的退出。
export async function logout() {
  await clearCookies()
  await config.set('nickname', '')
  await config.set('avatarUrl', '')
  await config.set('userId', 0)
  invalidateUserPlaylists()
  // 每日推荐是账号相关的，换账号后不能接着用上一个账号那份
  invalidateDaily() 
  try {

    // 顺手清掉 curl 的 cookie jar：留着会让下一次扫码带上上一次的匿名会话
    await rmQuiet(wecurlJarFile())
  } catch (e) {

  }
  try {
    /* global $falcon */
    // 首页/设置页/个人中心据此刷新
    $falcon.trigger('bpncm:login-done') 
  } catch (e) {}
  log('login', '已退出登录（登录态已从本地库清除）')
}
