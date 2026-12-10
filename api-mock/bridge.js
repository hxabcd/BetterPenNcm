// 原生桥 bridge 的模拟器夹具（仅调试构建）：devctl build/sim --mock 时由 aiot-cli 的
// api-mock 机制在编译期替换 import('bridge')，正式包不含本文件。
//
// 能力对齐 PC 模拟器（appx）的真实条件：
//   Fetch   → $falcon.jsapi.http.request（回调式、真出网；契约见 docs/device X5设备事实 §7：
//             成功 {result:"<body>"}、失败 {error:3,result:{errorMessage}}、无状态码/无响应头、
//             超时不回调须自计时）。Cookie 走 net/cookies.js 的 jar（jsapi.http 无 cookie 引擎，
//             与真机 Fetch 同构，发前注入/收后吸收的逻辑全部保留）。
//   Datas   → 内存盘（进程内 Map）。模拟器没有 JS 可用的文件读写；
//             本会话内 stat/readdir/readText/mkdir/rm 全可用，重启即清空。
//   Shell   → 无（模拟器没有 fork/exec）。execOk() = false，curl/du/ffmpeg 探测一律不可用，
//             下载引擎自动落 fetch-builtin 回退通道（jsapi.http 无 download，返回错误）。
//   Dbase   → 内存版 SQLite 子集：九张表（索引四张 + 关联两张 + kv + 每曲元数据/歌词）
//             全部可读写，db.js 发来的语句形状按需解析；**只在本会话内存里**（模拟器的
//             jsapi.storage 不工作，见下方 Dbase 段），重启即清空。
// 非目标：SQLite 事务/WAL/索引/类型亲和、curl 续传/Range、du/ffmpeg、音频播放
// （模拟器没有 soundPlayer）、输入法。这些只能上真机验（AGENTS.md「调试与设备操作」）。
//
// 调试形态声明：docs/调试与设备操作.md「模拟器调试构建」。
//
// sqlmock 也是 api-mock 里的一个文件（虚拟模块名就是文件名），所以这里按裸模块名引它；
// 两个文件只在 --mock 构建里存在。

import { Database as SqlDatabase } from 'sqlmock'

// ---------- Fetch：把 jsapi.http.request（回调式）接进原生任务协议 ----------

function jsapiHttp() {
  try {
    const j = ($falcon && $falcon.jsapi) || {}
    return j.http || null
  } catch (e) {
    return null
  }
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

function jsapiFire(opts, id) {
  const h = jsapiHttp()
  if (!h || typeof h.request !== 'function') {
    taskFinish(id, { error: '模拟器没有 $falcon.jsapi.http' })
    return
  }
  const timeout = (opts && opts.timeout) || 12000
  let done = false
  const timer = setTimeout(function () {
    if (!done) {
      done = true
      taskFinish(id, { error: '模拟器请求超时 ' + timeout + 'ms' })
    }
  }, timeout + 2000)
  try {
    h.request(
      {
        url: opts.url,
        method: opts.method || 'GET',
        // 契约：参数名单数 header；data 传字符串原样发
        header: opts.headers || {},
        data: opts.data === undefined || opts.data === null ? undefined : String(opts.data)
      },
      function (res) {
        if (done) return
        done = true
        clearTimeout(timer)
        if (res && res.error) {
          taskFinish(id, { error: (res.result && res.result.errorMessage) || ('http error ' + res.error) })
          return
        }
        // jsapi.http 不回状态码：网络通（没 error）按 200 记账，headers 恒为空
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

// ---------- Dbase：内存版 SQLite 子集（引擎在 api-mock/sqlmock.js） ----------
//
// 表结构与语句解析都在 sqlmock.js（独立虚拟模块，可单独自检）；这里只按 db.js 期望的形状包一层：
// open/exec 可 await，prepare 同步。
//
// 持久化做不到：模拟器的 jsapi.storage 不工作（实测 setStorage 后 getStorage 回
// {"error":3,"errorMessage":"get storage failed!"}），所以整库只在本会话内存里——
// 重启模拟器等于清空状态库与索引库（settings/登录态/歌单都要重新来）。真机不受影响。

function SimDatabase() {
  this._db = new SqlDatabase()
}

SimDatabase.prototype.open = function () {
  return this._db.open()
}

SimDatabase.prototype.exec = function (text) {
  this._db.exec(text)
  return 0
}

SimDatabase.prototype.prepare = function (sql) {
  return this._db.prepare(sql)
}

SimDatabase.prototype.close = function () {
  return 'OK'
}

const Dbase = {
  Database: SimDatabase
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
  return 'sim-mock(无原生桥；Fetch=jsapi.http Datas=内存盘 Dbase=内存 SQL 子集)'
}
export { Fetch, Datas, Shell, Dbase }
