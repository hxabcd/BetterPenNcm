

// 登录出网口：系统 curl（真 cookie jar）。
//
// 扫码走 legacy 明文表单（postForm，URL 保持 /api/...），验证码 / 密码 / 资料走 weapi（post）。
// 两条通道共用同一份 curl 调用与 jar 回收：-c 写出 Netscape jar，absorbJar() 并回
// net/cookies.js。post 默认带 jar 头；扫码通道例外 —— 未登录时只发 CLIENT_ID（见 login.js 的 qrCookie）。
// ⚠ fs 模块只有读接口，写这个 jar 文件只能借 curl 的 -c 或 shellWrite。
//
// 外部事实（2026-11-29 PC 实测）：明文 POST /api/login/qrcode/unikey（body type=1）回
// {"code":200,...} 并下发 NMTID；/api/login/qrcode/client/login 回 801。参考实现
// jwbb903/NetEaseMusic 的扫码也走这两个 legacy 明文接口：未登录时 Cookie 只发下面的
// CLIENT_ID，UA 用 Chrome/125（其源码注明 legacy 接口对移动端 UA 回 code:-460）。
// 以上口径参考该仓库 ui/src/utils/neteaseEapi.ts（legacyRequest）与 neteaseOfficial.ts
// （login/qr/key、login/qr/check 两个映射）的实现。
// 8821 的含义见 login.js 的 CODE.RISKY；触发时机没有定论，见该文件顶部。
import { weapiBody } from './crypto.js'
import { formBody } from '../../core/infra/net/request.js'
import { absorbCookieString, get as getCookie, header as cookieHeader } from '../../core/infra/net/cookies.js'
import { log, brief } from '../../core/infra/log.js'
import { fileExists, getFs } from '../../core/platform/fsutil.js'
import { has, run as shRun } from '../../core/platform/exec.js'
import { curlTlsFlag } from '../../core/platform/curl.js'
import { wecurlJarFile } from '../../core/infra/paths.js'

const BASE = 'https://music.163.com'
export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
// 本客户端自报身份：未登录时扫码请求只发这个串（不发 jar）。与参考实现逐字一致。
export const CLIENT_ID = 'os=pc; appver=2.9.7'
const REF = 'https://music.163.com/'

function jar() {
  return wecurlJarFile()
}

export async function available() {
  return has('curl')
}

// curl 写出的 Netscape cookie 文件 → {name: value}：7 个 tab 分隔字段，name/value 在 5/6 列，
// # 开头是注释，但 #HttpOnly_ 前缀后面仍是有效行
function parseJar(text) {
  const out = {}
  const lines = String(text || '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    let ln = lines[i]
    if (ln.charAt(ln.length - 1) === '\r') ln = ln.slice(0, -1)
    if (!ln) continue
    if (ln.indexOf('#HttpOnly_') === 0) ln = ln.slice(10)
    else if (ln.charAt(0) === '#') continue
    const f = ln.split('\t')
    if (f.length < 7) continue
    const name = f[5]
    const val = f[6]
    if (!name || !val) continue
    out[name] = val
  }
  return out
}

async function absorbJar() {
  let txt = ''
  try {
    if (!(await fileExists(jar()))) return 0
    const fs = await getFs()
    txt = (await fs.readFile(jar())) || ''
  } catch (e) {
    return 0
  }
  const map = parseJar(txt)
  const keys = Object.keys(map)
  if (!keys.length) return 0
  const parts = []
  for (let i = 0; i < keys.length; i++) parts.push(keys[i] + '=' + map[keys[i]])
  const n = absorbCookieString(parts.join('; '))
  if (n) log('curl', 'jar 回收 ' + n + ' 项 cookie: ' + keys.join(','))
  return n
}

// 日志脱敏：手机号保留前 3 后 4，验证码/密码整段打码。
// 出网口是唯一会打印请求明文的地方，凭据必须在这里拦掉，否则会顺着
// logserver 进 device_log.txt（PC 上那是明文文件）。
export function maskPayload(p) {
  const out = {}
  const keys = Object.keys(p || {})
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const v = p[k]
    if (k === 'captcha' || k === 'password' || k === 'md5_password') {
      out[k] = '******'
    } else if (k === 'phone' || k === 'cellphone') {
      const s = String(v === undefined || v === null ? '' : v)
      out[k] = s.length > 7 ? s.slice(0, 3) + '****' + s.slice(-4) : '****'
    } else {
      out[k] = v
    }
  }
  return out
}

function tailCode(out) {
  const m = String(out || '').match(/HTTP=(\d{3})/)
  return m ? parseInt(m[1], 10) : 0
}

function stripTail(out) {
  const s = String(out || '')
  const i = s.lastIndexOf('HTTP=')
  return i < 0 ? s : s.slice(0, i)
}

// GET 首页，让服务端下发匿名 cookie（NMTID 等）——登录前先有会话
// 返回回收到的 cookie 项数（0 = 没拿到，不致命）
export async function prime() {
  const okCurl = await has('curl')
  if (!okCurl) return 0
  const ck = cookieHeader()
  const cmd =
    'curl -sS -L' + (await curlTlsFlag()) +
    ' --connect-timeout 8 -m 20 -A \'' + UA + '\' -e \'' + REF + '\'' +
    (ck ? ' -H \'Cookie: ' + ck + '\'' : '') +
    ' -c \'' + jar() + '\' -o /dev/null -w \'HTTP=%{http_code}\' \'' + BASE + '/\''
  try {
    const r = await shRun(cmd, 25000)
    log('curl', '引导首页 http=' + tailCode(r && r.stdout) + ' rc=' + (r && r.code))
  } catch (e) {
    log('curl', '引导首页失败: ' + ((e && e.message) || e))
    return 0
  }
  return await absorbJar()
}

// 一次 curl POST 的完整执行体：拼命令、跑、解析 HTTP= 尾部、回收 jar。post / postForm 共用。
// opts: {timeout, tag, raw, cookie}；cookie 显式给定时替代 jar 头（缺省用 jar 头）。
// 返回 null = 通道不可用或请求异常（调用方应回退内建 http）。
async function curlPost(url, body, payload, opts) {
  const o = opts || {}
  const ck = o.cookie === undefined || o.cookie === null ? cookieHeader() : String(o.cookie)
  const cmd =
    'curl -sS -L' + (await curlTlsFlag()) + ' --connect-timeout 8 -m ' +
    (o.timeout ? Math.ceil(o.timeout / 1000) : 20) +
    ' -A \'' + UA + '\' -e \'' + REF + '\'' +
    ' -H \'Content-Type: application/x-www-form-urlencoded\'' +
    (ck ? ' -H \'Cookie: ' + ck + '\'' : '') +
    ' -c \'' + jar() + '\'' +
    ' --data-raw \'' + body + '\'' +
    ' -w \'\\nHTTP=%{http_code}\' \'' + url + '\''

  let r = null
  try {
    r = await shRun(cmd, (o.timeout || 20000) + 5000)
  } catch (e) {
    log('curl', (o.tag || '') + ' 请求异常: ' + ((e && e.message) || e))
    return null
  }
  const out = (r && r.stdout) || ''
  const status = tailCode(out)
  const respBody = stripTail(out)
  let json = null
  try {
    json = JSON.parse(respBody)
  } catch (e) {
    log('curl', (o.tag || '') + ' 响应非 JSON: ' + brief(respBody, 160))
  }
  if (o.tag) {
    log('curl', (o.tag || '') + ' url=' + url + ' 明文=' + brief(maskPayload(payload), 200))
    log('curl', (o.tag || '') + ' url=' + url + ' http=' + status + ' code=' + (json && json.code) +
      ' 体=' + brief(json || respBody, 200))

    if (o.raw) log('curl', o.tag + ' BODY=' + body)
  }

  // ⚠ jarCookies 必须带回给调用方：验证码 / 密码登录（/weapi/login/cellphone）的会话
  // cookie 只在 Set-Cookie 响应头里，响应体没有 cookie 字段；不计这一项调用方会算出
  // 「cookie 0 项」，界面就变成假的「登录成功但没取到 cookie」（真机实际收到 6 项）。
  const jarN = await absorbJar()
  return { status: status, json: json, body: respBody, headers: {}, jarCookies: jarN }
}

// weapi POST（curl 通道）。opts 见 curlPost；不要传 cookie（那会顶掉 jar 头）。
// 返回 {status, json, body, headers(恒为 {}), jarCookies}。
export async function post(path, payload, opts) {
  if (!(await has('curl'))) return null
  const p = Object.assign({}, payload)
  p.csrf_token = getCookie('__csrf') || ''

  const body = weapiBody(p)
  const url = BASE + path.replace('/api/', '/weapi/')
  return await curlPost(url, body, p, opts)
}

// legacy 明文表单 POST（curl 通道）。URL 原样，不换 /weapi/。opts 见 curlPost。
// 与 net/request.js 的 postForm 同名但不同层：这个返回 {status, json, body, headers, jarCookies}，
// 那个返回原始 {status, headers, body}（body 未解析）。
export async function postForm(path, payload, opts) {
  if (!(await has('curl'))) return null
  return await curlPost(BASE + path, formBody(payload), payload, opts)
}

// 用 /bin/sh 重定向写文本文件。⚠ 不要用在别处：产品数据一律进 SQLite（core/platform/db.js），
// 写文本只能借 shell（一次 fork，真机 92~139ms），fs 模块没有写接口。
// 内容用单引号包裹，内部单引号逐个转义——cookie 值里不会出现单引号。
export async function shellWrite(path, content) {
  const okCurl = await has('curl')
  if (!okCurl) return false
  const safe = String(content || '').replace(/'/g, "'\\''")
  const cmd = 'printf \'%s\' \'' + safe + '\' > \'' + path + '\''
  try {
    const r = await shRun(cmd, 8000)
    if (r && r.code === 0) return true
    log('curl', '写文件失败 rc=' + (r && r.code) + ' ' + brief(r && r.stderr, 120))
    return false
  } catch (e) {
    log('curl', '写文件异常: ' + ((e && e.message) || e))
    return false
  }
}
