// Dbase（SQLite）的模拟器客户端：只负责把 db.js 的调用转成 HTTP，真活由
// `scripts/sim_server.py`（PC 上的真 sqlite3）干，库文件落在项目根 `.sim-data/`。
//
// 为什么能这么搬：db.js 对 Dbase 的调用**全部 await**（open / exec / prepare / bind / run /
// all / columnNameList / finalize），没有同步约束，所以整层可以放到进程外；换来的是真 SQL +
// 落盘（重启模拟器不再清空登录态/设置/索引），并把原来 370 行 SQL 子集解析器扔掉了。
//
// 形状对齐 db.js 的 `okRc`：成功 → 0，失败 → 错误文本（字符串）。抛异常也要留在外面兜住。

// PC 侧服务（输入 / HTTPS 代发 / SQLite 同一个进程，见 scripts/sim_server.py）
const BASE = 'http://127.0.0.1:8899/sql'
// 单条语句的等待上限：SQL 服务在本机，正常是几毫秒；超了就当失败，别让页面挂在 await 上
const TIMEOUT_MS = 6000

let warned = false

function jsapiHttp() {
  try {
    const f = typeof $falcon !== 'undefined' ? $falcon : null
    return (f && f.jsapi && f.jsapi.http) || null
  } catch (e) {
    return null
  }
}

function warnOnce(why) {
  if (warned) return
  warned = true
  try {
    console.warn('[sim-mock] SQLite 服务不可用：' + why + '（状态库/索引库会降级为空）')
  } catch (e) {}
}

/** POST 一段 JSON 到 SQL 服务；resolve 服务端返回的对象，失败 reject */
function call(path, payload) {
  return new Promise(function (resolve, reject) {
    const h = jsapiHttp()
    if (!h || typeof h.request !== 'function') {
      warnOnce('拿不到 $falcon.jsapi.http')
      reject(new Error('没有 $falcon.jsapi.http'))
      return
    }
    let done = false
    const timer = setTimeout(function () {
      if (done) return
      done = true
      reject(new Error('SQLite 服务无响应（' + path + '）'))
    }, TIMEOUT_MS)
    try {
      h.request(
        {
          url: BASE + path,
          method: 'POST',
          header: { 'Content-Type': 'application/json' },
          // appx 的 jsapi.http 只发对象体（字符串会被丢成 Content-Length: 0），这里直接给对象
          data: payload || {}
        },
        function (res) {
          if (done) return
          done = true
          clearTimeout(timer)
          if (res && res.error) {
            const msg = (res.result && res.result.errorMessage) || 'error ' + res.error
            warnOnce(msg)
            reject(new Error(msg))
            return
          }
          try {
            resolve(JSON.parse(String(res.result || '{}')))
          } catch (e) {
            reject(new Error('SQLite 响应不是 JSON'))
          }
        }
      )
    } catch (e) {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e)
    }
  })
}

function errText(e) {
  return (e && e.message) || String(e)
}

function Statement(id) {
  this._id = id
  this._cols = []
}

Statement.prototype.bind = function (params) {
  return call('/bind', { id: this._id, params: params || [] }).then(function () {
    return 0
  }, function (e) {
    return errText(e)
  })
}

Statement.prototype.run = function () {
  const self = this
  return call('/run', { id: this._id }).then(function (r) {
    return r && r.error ? r.error : 0
  }, function (e) {
    return errText(e)
  })
}

Statement.prototype.all = function () {
  const self = this
  return call('/all', { id: this._id }).then(function (r) {
    if (r && r.error) return []
    self._cols = r.cols || []
    return r.rows || []
  }, function (e) {
    warnOnce(errText(e))
    return []
  })
}

Statement.prototype.columnNameList = function () {
  const self = this
  if (self._cols && self._cols.length) return Promise.resolve(self._cols)
  return call('/columns', { id: self._id }).then(function (r) {
    return (r && r.cols) || []
  }, function () {
    return []
  })
}

Statement.prototype.finalize = function () {
  return call('/finalize', { id: this._id }).then(function () {
    return 0
  }, function () {
    return 0
  })
}

export function Database() {
  this._name = ''
}

Database.prototype.open = function (path) {
  const raw = String(path || 'sim.db')
  const parts = raw.split('/')
  this._name = parts[parts.length - 1] || 'sim.db'
  const name = this._name
  return call('/open', { name: name, path: raw }).then(function (r) {
    if (r && r.error) return '打开失败：' + r.error
    return 0
  }, function (e) {
    return '打开失败：' + errText(e)
  })
}

Database.prototype.exec = function (text) {
  const name = this._name
  return call('/exec', { name: name, sql: String(text || '') }).then(function (r) {
    return r && r.error ? r.error : 0
  }, function (e) {
    return errText(e)
  })
}

Database.prototype.prepare = function (sql) {
  const self = this
  return call('/prepare', { name: self._name, sql: String(sql || '') }).then(function (r) {
    if (r && r.error) {
      warnOnce('prepare 失败：' + r.error)
      return null
    }
    return new Statement(r.id)
  }, function (e) {
    warnOnce('prepare 异常：' + errText(e))
    return null
  })
}

Database.prototype.close = function () {
  return 0
}
