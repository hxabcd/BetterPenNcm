// 原生桥 `bridge` —— 全工程唯一的平台能力入口（fs / http / exec / sqlite3）。
//
// 能力由随包的 `libs/libjsapi_bridge.so` 注册成一个 C 模块 `bridge`，四个命名空间：
//   Shell  —— fork + /bin/sh -c（带超时强杀）            → exec.js
//   Fetch  —— libcurl 请求 / 整文件下载（收响应头）        → net/request.js、infra/log.js
//   Datas  —— 同步文件系统（stat / 目录 / 读文本 / 建删改名） → platform/fsutil.js
//   Dbase  —— SQLite Database/Statement（形状同旧 sqlite3 模块）→ platform/db.js
// 没有回退链：`import('bridge')` 失败就是「这台机器没有原生桥」，调用方按能力缺失降级，
// 不再去 import 宿主的 `fs` / `http` / `process` / `sqlite3` 裸模块（S7 也走本模块）。
// 装错 ABI 的包（例如 S7 装 aarch64 包）就是这个状态：宿主 dlopen 报 wrong ELF class 后跳过该
// 扩展、应用继续跑，只是四个能力全缺 —— summary().level === 'warn'。
//
// 长操作（网络 / 命令）是原生后台线程 + JS 轮询 takeResult：QuickJS 上下文非线程安全，
// 不能从后台线程 resolve Promise。原生侧把结果压成 JSON 文本，这里解析并归一化。
// 不 import log.js：log.js 反过来用本文件（防递归），失败一律静默，由调用方记。

/** 轮询间隔：原生任务通常是 I/O 等待，80ms 足够小又不至于把主线程占满 */
const POLL_MS = 80

/** 读文本文件的上限；封面 / 曲目元数据都远小于它，超出按截断处理（原生侧保证不越界） */
const READ_TEXT_MAX = 2 * 1024 * 1024

/** 桥缺失时给用户看的一句话；调用点统一引用它，别再各处抄一份文案 */
export const NO_BRIDGE = '原生桥未加载（装错 ABI 包？）'

let mod = null // 已加载的模块句柄（可能是 {default: {...}} 包一层）
let loading = null // 进行中的 import；成功后换成 resolved promise，失败后保持 null
let sumCache = null // summary() 的进程内缓存（boot 调一次）

/** 从模块句柄里取一个成员，兼容 `{M}` 与 `{default: {M}}` 两种形态 */
function member(name) {
  const m = mod
  if (!m) return null
  if (m[name] !== undefined && m[name] !== null) return m[name]
  const d = m.default
  if (d && d[name] !== undefined && d[name] !== null) return d[name]
  return null
}

/** 调模块根上的函数（takeResult / cancelAll 这类），异常吞掉给 null */
function callRoot(name, args) {
  const fn = member(name)
  if (typeof fn !== 'function') return null
  try {
    return fn.apply(mod, args || [])
  } catch (e) {
    return null
  }
}

/**
 * 加载原生模块（幂等）。`globalThis.__bridge_mod` 是测试注入位：
 * 自检脚本用它在 Node 里塞一份假模块，不走 import。
 */
export function load() {
  if (globalThis.__bridge_mod) {
    mod = globalThis.__bridge_mod
    return Promise.resolve(mod)
  }
  if (loading) return loading
  loading = import('bridge')
    .then(function (m) {
      mod = m || null
      return mod
    })
    .catch(function () {
      // 没有扩展 / ABI 不匹配 / 宿主跳过：永久 null，不反复重试 —— 每次 import 都是一遍宿主查找，
      // 而错 ABI 的包在整次运行里都不会变好。所以失败也把 promise 留在 loading 上，只是它 resolve null。
      mod = null
      return null
    })
  return loading
}

/** 取命名空间对象（Shell / Fetch / Datas / Dbase）；缺失给 null */
function ns(name) {
  const v = member(name)
  return v && typeof v === 'object' ? v : null
}

/** 轮询原生任务结果；超时（timeoutMs + 5s 兜底）resolve null（任务继续跑，结果被丢弃） */
function pollJob(id, timeoutMs) {
  return new Promise(function (resolve) {
    const deadline = Date.now() + (timeoutMs > 0 ? timeoutMs : 15000) + 5000
    const tick = function () {
      const raw = callRoot('takeResult', [id])
      if (raw) {
        let obj = null
        try {
          obj = JSON.parse(String(raw))
        } catch (e) {
          obj = null
        }
        resolve(obj || {})
        return
      }
      if (Date.now() > deadline) {
        resolve(null)
        return
      }
      setTimeout(tick, POLL_MS)
    }
    setTimeout(tick, POLL_MS)
  })
}

// 收发头都走 "Key: value\r\n" 文本行（原生侧不解析 header，省一份 C 代码）
function headersToText(h) {
  if (!h) return ''
  const keys = Object.keys(h)
  const lines = []
  for (let i = 0; i < keys.length; i++) {
    const v = h[keys[i]]
    if (v === undefined || v === null) continue
    lines.push(keys[i] + ': ' + String(v))
  }
  return lines.join('\r\n')
}

/** 原始响应头文本 → 对象（键统一小写；同名多值折叠为数组，set-cookie 靠这个保住） */
function parseHeaders(text) {
  const out = {}
  const lines = String(text || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].indexOf(':')
    // 状态行 / 空行没有冒号
    if (c <= 0) continue
    const k = lines[i].slice(0, c).trim().toLowerCase()
    const v = lines[i].slice(c + 1).trim()
    if (!k || !v) continue
    if (!out[k]) out[k] = v
    else if (Array.isArray(out[k])) out[k].push(v)
    else out[k] = [out[k], v]
  }
  return out
}

/** 解析 Datas 返回的 JSON 文本；空 / 坏 JSON 给默认值 */
function jsonOf(raw, dflt) {
  if (!raw) return dflt
  try {
    const v = JSON.parse(String(raw))
    return v === null || v === undefined ? dflt : v
  } catch (e) {
    return dflt
  }
}

/**
 * Datas 归一化成 fs 形状（与旧桥一致：全 await、失败给安全默认、不抛）。
 * 平台 fs 没有写接口的旧约定在 JS 侧继续成立：这里不暴露 writeText，写文本走 db.js
 * （shell 重定向写文件每次都是一次 fork，真机 92~140ms）。
 */
function wrapDatas(d) {
  return {
    exists: async function (p) {
      try {
        return !!d.exists(p)
      } catch (e) {
        return false
      }
    },
    stat: async function (p) {
      try {
        const st = jsonOf(d.stat(p), null)
        if (!st) return null
        return { size: Number(st.size) || 0, mtimeMs: Number(st.mtimeMs) || 0, isDir: !!st.isDir }
      } catch (e) {
        return null
      }
    },
    readdir: async function (p) {
      try {
        const arr = jsonOf(d.readdir(p), [])
        return Array.isArray(arr) ? arr : []
      } catch (e) {
        return []
      }
    },
    readFile: async function (p) {
      try {
        const t = d.readText(p, READ_TEXT_MAX)
        return t === undefined || t === null ? '' : String(t)
      } catch (e) {
        return ''
      }
    },
    mkdir: async function (p) {
      try {
        return !!d.mkdir(p)
      } catch (e) {
        return false
      }
    },
    // 递归删：非空目录（音频 + 封面）只有递归能删掉，旧桥当年传 0 让删除下载永远失败
    rm: async function (p) {
      try {
        return !!d.rm(p, 1)
      } catch (e) {
        return false
      }
    }
  }
}

/**
 * Fetch 归一化成 http 形状，与旧内建 `http` 模块对齐。
 * 差异：body 含 NUL 不截断（宿主内建模块遇到 NUL 会截断）；download 走 tmp + rename 原子落盘，
 * 返回即完整（宿主那边返回时可能还没 flush 完，调用方的轮询等待兼容两种形态）。
 */
function wrapFetch(f) {
  return {
    request: async function (opts) {
      if (!opts || !opts.url) throw new Error('bridge.request: 缺 url')
      const timeout = opts.timeout || 12000
      const id = f.request(
        opts.url,
        opts.method || 'GET',
        headersToText(opts.headers),
        opts.data === undefined || opts.data === null ? null : String(opts.data),
        timeout
      )
      if (!id) throw new Error('bridge.request 起不来（原生通道不可用）')
      const r = await pollJob(id, timeout)
      if (!r) throw new Error('bridge.request 超时无结果')
      if (r.error) throw new Error(r.error)
      return { status: r.status || 0, headers: parseHeaders(r.headers), body: r.body || '' }
    },
    download: async function (opts) {
      if (!opts || !opts.url || !opts.outPath) throw new Error('bridge.download: 缺 url/outPath')
      const timeout = opts.timeout || 60000
      const id = f.download(opts.url, opts.outPath, headersToText(opts.headers), timeout)
      if (!id) throw new Error('bridge.download 起不来（原生通道不可用）')
      const r = await pollJob(id, timeout)
      if (!r) throw new Error('bridge.download 超时无结果')
      if (!r.ok) throw new Error(r.error || 'status=' + (r.status || 0))
      return { status: r.status || 0, raw: r }
    }
  }
}

/**
 * Shell 归一化成 process 形状：只支持工程里实际用到的
 * `exec('/bin/sh', ['-c', cmd], {timeout, maxBuffer})`，返回 {code, stdout, stderr}。
 * 通道失败（任务起不来 / 超时无结果）返回 null —— 与 exec.js run() 的「通道不可用 = null」一致。
 */
function wrapShell(s) {
  return {
    exec: async function (file, args, opts) {
      if (file !== '/bin/sh' || !args || args[0] !== '-c' || typeof args[1] !== 'string') {
        throw new Error("bridge.exec 仅支持 exec('/bin/sh', ['-c', cmd]) 形态")
      }
      opts = opts || {}
      const timeout = opts.timeout || 15000
      const id = s.exec(args[1], timeout, opts.maxBuffer || 262144)
      if (!id) return null
      const r = await pollJob(id, timeout)
      if (!r) return null
      return {
        code: typeof r.code === 'number' ? r.code : -1,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || '')
      }
    }
  }
}

/** Datas 形状的 fs（不可用给 null）。调用方：platform/fsutil.js */
export async function getDatas() {
  await load()
  const d = ns('Datas')
  return d ? wrapDatas(d) : null
}

/** http 形状的通道（不可用给 null）。调用方：net/request.js、infra/log.js */
export async function getFetch() {
  await load()
  const f = ns('Fetch')
  return f ? wrapFetch(f) : null
}

/** process 形状的命令通道（不可用给 null）。调用方：platform/exec.js */
export async function getShell() {
  await load()
  const s = ns('Shell')
  return s ? wrapShell(s) : null
}

/** sqlite3 模块形状的 {Database, Statement}（不可用给 null）。调用方：platform/db.js */
export async function getDbase() {
  await load()
  const d = ns('Dbase')
  if (!d || typeof d.Database !== 'function') return null
  return d
}

/** 取消全部在跑的原生任务（应用退出 / 切曲时清队列） */
export function cancelAll() {
  callRoot('cancelAll', [])
}

/**
 * 启动体检：四个能力各探一次布尔，派生出「桥可用」位并压成一行日志。
 * **只观测、不门控**（PStore 的 store.js 同款）：缺哪个能力由对应入口自己降级，
 * 这里只让一行日志和首页状态位能说清「缺哪一类」——
 *   dbase 缺 = 设备没有 sqlite 库，只影响本地库；
 *   shell 缺 = curl / du 这类命令不可用；
 *   fetch 缺 = 整个应用不可用（业务请求全走它）。
 * 进程内缓存，boot 调一次即可（之后再调不会再探）。
 */
export async function summary() {
  await load()
  if (sumCache) return sumCache
  const dbase = ns('Dbase')
  const s = {
    shell: !!ns('Shell'),
    fetch: !!ns('Fetch'),
    datas: !!ns('Datas'),
    // Dbase 的判据是「能 new Database」，空对象不算：db.js 就是拿 Database 用的
    dbase: !!(dbase && typeof dbase.Database === 'function')
  }
  // 派生位只看 shell / fetch / datas（PStore 的 bridge = shell || fetch || datas）：
  // dbase 缺只影响本地库，照样算「桥在」，由 s.dbase 单独表达
  s.bridge = s.shell || s.fetch || s.datas
  const keys = ['shell', 'fetch', 'datas', 'dbase']
  const missing = keys.filter(function (k) {
    return !s[k]
  })
  const present = keys.filter(function (k) {
    return s[k]
  })
  s.level = !s.bridge ? 'warn' : missing.length ? 'info' : 'ok'
  // line 只给正文，不带 `[bridge] ` 前缀：日志层的 log('bridge', line) 自己会加标签，
  // 这里再带一遍会打成 `[12:34:56][bridge] [bridge] shell=1 …`
  s.line = s.bridge
    ? 'shell=' + +s.shell + ' fetch=' + +s.fetch + ' datas=' + +s.datas + ' dbase=' + +s.dbase
    : '原生模块未加载（可用: ' + (present.join(', ') || '无') + '）'
  sumCache = s
  return s
}

/**
 * 原生侧自报的运行时定位信息，形如 `curl=/abs/path sqlite=/abs/path`（没加载上的是 `none`）。
 * 仅用于人工排查：真机上这两个路径应指向 `<pkg>/<appid>/<slot>/libs/`，不是 `/usr/lib`。
 */
export function version() {
  const v = callRoot('version', [])
  return v === undefined || v === null ? '' : String(v)
}
