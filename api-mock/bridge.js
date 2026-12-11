// 原生桥 bridge 的模拟器夹具（仅调试构建）：devctl build/sim --mock 时由 aiot-cli 的
// api-mock 机制在编译期替换 import('bridge')，正式包不含本文件。
//
// 能力对齐 PC 模拟器（appx）的真实条件：
//   Fetch   → $falcon.jsapi.http.request（回调式、真出网；契约见 docs/device X5设备事实 §7：
//             成功 {result:"<body>"}、失败 {error:3,result:{errorMessage}}、无状态码/无响应头、
//             超时不回调须自计时）。https 由 scripts/sim_fetch_proxy.py 代发——appx 的 libcurl
//             没编进 TLS（`curl_easy_perform failed, errorCode: 1`）。Cookie 走 net/cookies.js
//             的 jar，与真机 Fetch 同构。
//   Datas   → 内存盘（进程内 Map）。模拟器没有 JS 可用的文件读写，而 Datas 是同步接口
//             （exists/stat/readdir/readText 同步返回值），没法搬出进程；重启即清空。
//   Shell   → 无（模拟器没有 fork/exec）。execOk() = false，curl/du/ffmpeg 探测一律不可用，
//             下载引擎自动落 fetch-builtin 回退通道（jsapi.http 无 download，返回错误）。
//   Dbase   → PC 上的真 sqlite3（客户端 api-mock/sqlite_client.js，服务 scripts/sim_sql_server.py）；
//             库文件落在项目根 `.sim-data/`，重启模拟器后登录态/设置/索引都还在。
// 非目标：curl 续传/Range、du/ffmpeg、音频播放（模拟器没有 soundPlayer）、封面落盘。
// 这些只能上真机验（AGENTS.md「调试与设备操作」）。
//
// 调试形态声明：docs/调试与设备操作.md「模拟器调试构建」。
//
// sqlite_client 也是 api-mock 里的一个文件（虚拟模块名就是文件名，裸模块名引用）；
// 两个文件只在 --mock 构建里存在。

import { Database as SqlDatabase } from 'sqlite_client'

// ---------- Fetch：把 jsapi.http.request（回调式）接进原生任务协议 ----------

function jsapiHttp() {
  try {
    const j = ($falcon && $falcon.jsapi) || {}
    return j.http || null
  } catch (e) {
    return null
  }
}

// appx 的 stdout 被 sim 丢进 DEVNULL：请求轨迹回报给输入服务的 /log，`/stats` 里就能看到
// 「应用收到文本之后到底发了什么请求」。日志服务自己也走 Fetch（每 2s 一条），报进来会把
// trace 刷屏、把有用的一条挤出去，所以它本身不报；只报前 60 条。
let traceBudget = 60

function trace(msg) {
  if (traceBudget <= 0) return
  if (msg.indexOf('127.0.0.1:8888') >= 0) return
  traceBudget -= 1
  try {
    const h = jsapiHttp()
    if (h && typeof h.request === 'function') {
      h.request(
        {
          url: 'http://127.0.0.1:8899/log?msg=' + encodeURIComponent('[fetch] ' + msg),
          method: 'GET',
          header: {}
        },
        function () {}
      )
    }
  } catch (e) {}
}

// ---------- Fetch / Shell：模拟原生「任务 id + takeResult 轮询」协议 ----------
//
// bridge.js 的 wrapFetch / wrapShell 对原生模块的调用形态是同步返回任务 id：
//   const id = f.request(url, method, headersText, data, timeout)
//   const id = f.download(url, outPath, headersText, timeout)
//   const id = s.exec(cmd, timeout, maxBuffer)
// 然后 pollJob 调 takeResult(id) 直到拿到 JSON 文本（或超时放弃）。
// 这里用 pending 任务表对齐：发起时把 jsapi.http 的异步回调结果挂到表里，
// takeResult 出结果（JSON 文本）后清表。

// 任务表：id → { result: JSON 文本 | null }
const tasks = {}
let taskSeq = 0

function taskStart() {
  taskSeq += 1
  const id = 'sim' + taskSeq
  tasks[id] = { result: null }
  return id
}

function taskFinish(id, obj) {
  const t = tasks[id]
  if (t) t.result = JSON.stringify(obj)
}

// 归一化调用形态。bridge.js 的 wrapFetch 沿用原生模块协议——**位置参数**
// `f.request(url, method, headersText, data, timeout)`（headers 是 "K: v" 文本行）。
function normalizeCall(args) {
  if (typeof args[0] === 'string') {
    return {
      url: args[0],
      method: args[1],
      headers: parseHeaderText(args[2]),
      data: args[3],
      timeout: args[4]
    }
  }
  return args[0] || {}
}

// "Key: value\r\n" 文本行 → 对象（与 bridge.js parseHeaders 同一协议；这里只发不收，
// 折叠逻辑从简：同名后值覆盖前值）
function parseHeaderText(text) {
  const out = {}
  const lines = String(text || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].indexOf(':')
    if (c <= 0) continue
    const k = lines[i].slice(0, c).trim()
    const v = lines[i].slice(c + 1).trim()
    if (k && v) out[k] = v
  }
  return out
}

// appx 的 libcurl 没编进 TLS（https 请求一律 `curl_easy_perform failed, errorCode: 1`
// = CURLE_UNSUPPORTED_PROTOCOL），所以 https 交给 PC 侧的 scripts/sim_fetch_proxy.py 代发：
// 改写成 http://127.0.0.1:8898/proxy?url=<整条原始 URL>，那边用 Python 的 TLS 真发。
const PROXY = 'http://127.0.0.1:8898/proxy?url='

function toWire(url) {
  const u = String(url || '')
  return /^https:\/\//i.test(u) ? PROXY + encodeURIComponent(u) : u
}

// appx 的 jsapi.http 只认**对象**形态的 `data`：传字符串时 body 恒为空
// （实测 data:'AAAA' → Content-Length: 0；data:{k:'v'} → {"k": "v"}，与真机相反）。
// 而且对象怎么编码取决于 Content-Type：application/json → JSON，其余 → form（`k=v&...`）。
// 所以这里统一强制 application/json 拿到确定的 JSON 体，原 Content-Type 放进 `__ct`，
// 接收端（TLS 代理 / 输入服务 / 日志服务）拆包后按 `__ct` 还原。
function wrapBody(opts) {
  if (opts.data === undefined || opts.data === null) return undefined
  const raw = String(opts.data)
  const hdrs = opts.headers || {}
  const ct = hdrs['Content-Type'] || hdrs['content-type'] || 'application/octet-stream'
  return { __simBody: raw, __ct: ct }
}

/** 把 body 打成 JSON 体：Content-Type 必须换成 application/json 才不会被编成 form */
function wireHeaders(opts) {
  const src = opts.headers || {}
  const out = {}
  const keys = Object.keys(src)
  for (let i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === 'content-type') continue
    out[keys[i]] = src[keys[i]]
  }
  if (opts.data !== undefined && opts.data !== null) out['Content-Type'] = 'application/json'
  return out
}

function jsapiFire(opts, id) {
  const h = jsapiHttp()
  if (!h || typeof h.request !== 'function') {
    taskFinish(id, { error: '模拟器没有 $falcon.jsapi.http' })
    return
  }
  const timeout = (opts && opts.timeout) || 12000
  let done = false
  trace('→ ' + (opts.method || 'GET') + ' ' + String(opts.url).slice(0, 120))
  const timer = setTimeout(function () {
    if (!done) {
      done = true
      trace('← 超时 ' + String(opts.url).slice(0, 80))
      taskFinish(id, { error: '模拟器请求超时 ' + timeout + 'ms' })
    }
  }, timeout + 2000)
  try {
    h.request(
      {
        url: toWire(opts.url),
        method: opts.method || 'GET',
        // 契约：参数名单数 header；data 必须是对象（见 wrapBody 的实测说明）
        header: wireHeaders(opts),
        data: wrapBody(opts)
      },
      function (res) {
        if (done) return
        done = true
        clearTimeout(timer)
        if (res && res.error) {
          trace('← 失败 ' + String((res.result && res.result.errorMessage) || res.error).slice(0, 60))
          taskFinish(id, { error: (res.result && res.result.errorMessage) || ('http error ' + res.error) })
          return
        }
        // jsapi.http 不回状态码：网络通（没 error）按 200 记账，headers 恒为空
        trace('← ' + (typeof res.result === 'string' ? res.result.length : 0) + 'B ' + String(opts.url).slice(0, 80))
        taskFinish(id, { status: 200, headers: '{}', body: res && typeof res.result === 'string' ? res.result : '' })
      }
    )
  } catch (e) {
    if (!done) {
      done = true
      clearTimeout(timer)
      taskFinish(id, { error: (e && e.message) || String(e) })
    }
  }
}

const Fetch = {
  request: function (url, method, headersText, data, timeout) {
    const opts = normalizeCall([url, method, headersText, data, timeout])
    if (!opts || !opts.url) return null
    const id = taskStart()
    jsapiFire(opts, id)
    return id
  },
  download: function (url, outPath, headersText, timeout) {
    // jsapi.http 没有 download 契约（X5 实测 savePath 语义不可控），且模拟器没有
    // 文件写入：报告任务失败，让调用方走「下载失败」分支（UI 提示、缓存不落半截）
    if (!url || !outPath) return null
    const id = taskStart()
    trace('✗ download ' + String(url).slice(0, 90))
    setTimeout(function () {
      taskFinish(id, { ok: false, error: '模拟器没有文件写入，download 不可用（封面/音频请上真机验）' })
    }, 0)
    return id
  }
}

// ---------- Datas：内存盘 ----------

// path → {size, mtimeMs, isDir, text}；目录就是 isDir:true 的条目
const disk = {}
let seq = 0

function nowMs() {
  return Date.now()
}

function normPath(p) {
  return String(p || '').replace(/\/{2,}/g, '/')
}

function parentOf(p) {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '' : p.slice(0, i)
}

// mkdir -p 语义：逐级补 isDir 条目（真机 Datas.mkdir 递归，同语义）
function mkdirp(p) {
  const parts = normPath(p).split('/')
  let cur = ''
  for (let i = 0; i < parts.length; i++) {
    cur = cur ? cur + '/' + parts[i] : parts[i]
    if (!cur) continue
    const e = disk[cur]
    if (e && !e.isDir) return false
    if (!e) disk[cur] = { isDir: true, mtimeMs: nowMs(), text: '', size: 0 }
  }
  return true
}

const Datas = {
  exists: function (p) {
    return !!disk[normPath(p)]
  },
  stat: function (p) {
    const e = disk[normPath(p)]
    if (!e) return null
    return JSON.stringify({ size: e.isDir ? 0 : e.size, mtimeMs: e.mtimeMs, isDir: e.isDir })
  },
  readdir: function (p) {
    const dir = normPath(p).replace(/\/+$/, '')
    const e = disk[dir]
    if (!e || !e.isDir) return '[]'
    const names = []
    const keys = Object.keys(disk)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      if (k === dir) continue
      const parent = parentOf(k)
      if (parent === dir || (dir === '' && k.indexOf('/') < 0)) names.push(k.slice(dir ? dir.length + 1 : 0))
    }
    return JSON.stringify(names)
  },
  readText: function (p, max) {
    const e = disk[normPath(p)]
    if (!e || e.isDir) return ''
    const t = e.text || ''
    const cap = max || 2 * 1024 * 1024
    return t.length > cap ? t.slice(0, cap) : t
  },
  mkdir: function (p) {
    return mkdirp(p)
  },
  // rm(递归)：前缀匹配整段删（真机 Datas.rm 递归删目录，同语义）
  rm: function (p) {
    const target = normPath(p).replace(/\/+$/, '')
    if (!disk[target]) return false
    const keys = Object.keys(disk)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      if (k === target || k.indexOf(target + '/') === 0) delete disk[k]
    }
    return true
  }
}

// 上层 boot 会建 downloads/cache/thumbs 三个目录（fsutil.ensureDir），先铺好，
// 让「目录存在」的判定与真机一致
mkdirp('/sim/data/downloads')
mkdirp('/sim/data/cache/thumbs')

// ---------- Shell：无 exec（模拟器没有 fork；exec.js 按「通道不可用」降级） ----------

const Shell = {
  exec: function (cmd, timeout, maxBuffer) {
    return null
  }
}

// ---------- Dbase：PC 上的真 sqlite3（客户端在 api-mock/sqlite_client.js） ----------
//
// 客户端只做 HTTP 转发，库文件由 scripts/sim_sql_server.py 落在项目根 `.sim-data/`：
// 真 SQL、真索引、**重启后数据还在**（原内存子集一重启就把登录态/设置/索引全清了）。
// db.js 对 Dbase 的调用全是 await 的，所以这一层搬到进程外没有任何契约摩擦。

const Dbase = {
  Database: SqlDatabase
}

// ---------- 根成员（bridge.js 的 callRoot 走这里） ----------

export const takeResult = function (id) {
  const t = tasks[id]
  if (!t || !t.result) return null
  delete tasks[id]
  return t.result
}
export const cancelAll = function () {
  const keys = Object.keys(tasks)
  for (let i = 0; i < keys.length; i++) delete tasks[keys[i]]
}
export const version = function () {
  return 'sim-mock(无原生桥；Fetch=jsapi.http+TLS 代理 Datas=内存盘 Dbase=PC 真 sqlite3)'
}
export { Fetch, Datas, Shell, Dbase }
