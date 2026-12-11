// 模拟器的「系统输入法」替身（api-mock 只在 --mock 构建里存在）。
//
// appx 只注册 pm / nvue / $service / $service_proxy / $am 五个 QJS loader，没有 `global`
// 裸模块，于是 systemKeyboard.available() 恒 false、搜索与登录的文本框在 PC 上点不开。
//
// 这里把 startTextEdit 接到 PC 上的 `scripts/sim_server.py`（由 `devctl sim start`
// 自动随模拟器拉起、`sim stop` 一起关掉）：点文本框 → 浏览器页面里打字回车 → 文本回到应用。
// 服务不在就**直接取消**（不伪造任何值——假数据比没有更难查）。
//
// 传输形态：一个请求 = 一轮长轮询（服务端挂住最多 8s，有字就当场回），**全程不用 Promise**。
// 实测在 appx 里 api-mock 模块的 Promise 链只推进第一段：登记到达了服务端，之后
// `setTimeout` 重排的轮询一次都没发出，用户打的字一直挂在服务端没人取。回调式没有这个
// 断点——文字直接从被挂住的那个请求的 callback 里出来。

// PC 侧服务（输入 / HTTPS 代发 / SQLite 同一个进程，见 scripts/sim_server.py）
const BASE = 'http://127.0.0.1:8899'
// 服务端一轮最多挂多久；到期空手回来就立刻再发一轮（递归调用，不进 setTimeout）
const HOLD_S = 8
// 等用户打字的上限：太短会在人还没打完就取消，太长会让页面「卡在输入中」
const WAIT_MS = 120000
// 同一条通道连续失败这么多次就放弃
const MAX_ERRS = 6

// 当前有效的输入会话序号：应用每次 startTextEdit 都会 +1。旧会话的长轮询可能还挂在服务端，
// 它拿到文字时必须还回去（否则新会话永远等不到，用户看到的就是「打字没人接」）。
let liveToken = 0

// 这个文件是 aiot-cli 的虚拟模块，作用域里**没有 `$falcon`**（框架只给 src/ 下的应用源码注入），
// 但 `$falcon.jsapi.http` 是访问 PC 服务的唯一通道，所以先探一次并在日志里说清楚。
let httpWarned = false

function jsapiHttp() {
  try {
    const f = typeof $falcon !== 'undefined' ? $falcon : null
    return (f && f.jsapi && f.jsapi.http) || null
  } catch (e) {
    return null
  }
}

function warnOnce(why) {
  if (httpWarned) return
  httpWarned = true
  try {
    console.warn('[sim-mock] 输入通道不可用：' + why + '（点文本框会直接取消）')
  } catch (e) {}
}

function svc(path) {
  return BASE + path
}

// appx 的 stdout 被 sim 丢进 DEVNULL，console 看不到东西；关键节点顺手回报给服务端，
// 出事时 `curl http://127.0.0.1:8899/stats` 就是唯一现场。
function trace(msg) {
  const h = jsapiHttp()
  if (!h || typeof h.request !== 'function') return
  try {
    h.request({ url: svc('/input/log?msg=' + encodeURIComponent(msg)), method: 'GET', header: {} }, function () {})
  } catch (e) {}
}

function post(path, body) {
  const h = jsapiHttp()
  if (!h || typeof h.request !== 'function') return
  try {
    h.request(
      {
        url: svc(path),
        method: 'POST',
        header: { 'Content-Type': 'text/plain; charset=utf-8' },
        data: String(body)
      },
      function () {}
    )
  } catch (e) {}
}

export function Global() {
  const cbs = []
  this.textEditFinished = {
    on: function (cb) {
      if (typeof cb === 'function') {
        cbs.push(cb)
        trace('注册完成回调 cbs=' + cbs.length)
      }
    },
    off: function (cb) {
      const i = cbs.indexOf(cb)
      if (i >= 0) cbs.splice(i, 1)
    }
  }

  this.startTextEdit = function (json) {
    let cfg = {}
    try {
      cfg = JSON.parse(String(json || '{}'))
    } catch (e) {}
    const hint = encodeURIComponent(String(cfg.placeholder || cfg.text || ''))
    const my = ++liveToken
    let finished = false

    const finish = function (text) {
      if (finished) return
      finished = true
      const canceled = text === null || text === undefined
      if (!canceled && my !== liveToken) {
        // 这是被新一次输入顶掉的旧会话：文字还回去，别吞掉用户打的字
        trace('旧会话归还文本 len=' + String(text).length)
        post('/text', String(text))
        return
      }
      const payload = JSON.stringify({
        contents: canceled ? '' : String(text),
        editCanceled: canceled,
        editConfirmed: !canceled
      })
      trace((canceled ? '取消输入' : '投递文本 len=' + String(text).length) + ' cbs=' + cbs.length)
      const list = cbs.slice()
      for (let i = 0; i < list.length; i++) {
        try {
          list[i](payload)
        } catch (e) {}
      }
    }

    const h = jsapiHttp()
    if (!h || typeof h.request !== 'function') {
      warnOnce('拿不到 $falcon.jsapi.http')
      finish(null)
      return
    }

    const cancel = function (why) {
      if (finished) return
      trace('放弃：' + why)
      try {
        h.request({ url: svc('/input/done'), method: 'GET', header: {} }, function () {})
      } catch (e) {}
      finish(null)
    }

    const deadline = Date.now() + WAIT_MS
    let errs = 0
    let rounds = 0
    trace('开始等待 hint=' + (cfg.placeholder || cfg.text || '') + ' cbs=' + cbs.length)

    // 一轮 = 一个挂住的长轮询请求；空手回来就同步再发一轮，正常路径里没有任何定时器
    const round = function () {
      if (finished) return
      if (my !== liveToken) {
        finished = true
        return
      }
      const remain = deadline - Date.now()
      if (remain < 1500) {
        cancel('等太久')
        return
      }
      const hold = Math.max(2, Math.min(HOLD_S, Math.floor(remain / 1000)))
      let settled = false
      rounds += 1
      trace('第' + rounds + '轮 hold=' + hold)

      // jsapi.http 超时不回调：到点自己收尾，免得一直占着一个 finished=false 的死轮次
      setTimeout(function () {
        if (settled || finished) return
        settled = true
        trace('本轮无响应')
        setTimeout(round, 200)
      }, hold * 1000 + 3000)

      const empty = function () {
        if (settled || finished) return
        settled = true
        errs = 0
        round()
      }
      const failed = function (why) {
        if (settled || finished) return
        settled = true
        errs += 1
        trace('本轮失败 ' + why + ' (#' + errs + ')')
        if (errs >= MAX_ERRS) {
          cancel('通道反复失败：' + why)
          return
        }
        setTimeout(round, 400 * errs)
      }

      try {
        h.request(
          { url: svc('/input/wait?hint=' + hint + '&timeout=' + hold), method: 'GET', header: {} },
          function (res) {
            if (settled || finished) return
            if (res && res.error) {
              failed((res.result && res.result.errorMessage) || 'error ' + res.error)
              return
            }
            const body = typeof res.result === 'string' ? res.result : ''
            if (body) {
              settled = true
              finish(body)
              return
            }
            empty()
          }
        )
      } catch (e) {
        failed((e && e.message) || String(e))
      }
    }

    round()
  }

  // 网络状态：status.js 用 isOnline()；模拟器背后是真网络
  this.isOnline = function () {
    return true
  }
  this.fileExists = function () {
    return false
  }
  this.md5sum = function () {
    return ''
  }
  this.getDirectorySize = function () {
    return 0
  }
}
