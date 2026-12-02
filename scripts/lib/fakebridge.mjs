// PC 侧工装（**不是产品代码**，不进构建、不发设备）：离线自检共用的「假原生桥」，唯一出处。
// 形状对齐 native/csrc 注册的 bridge 模块：Shell / Fetch / Datas / Dbase + takeResult。
// 注入点固定是 globalThis.__bridge_mod —— src/core/platform/bridge.js 的 load() 优先取它。
// 这里只负责「同步给 job id，之后由 takeResult 吐 JSON 文本」；真正的异步作业与轮询在
// bridge.js 的 pollJob 里，别在这份假桥里再造一套调度。

import { exec as cpExec } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * 作业表：id → 已完成结果的 JSON 文本，取走即删（与原生侧 takeResult 同语义）。
 * `seeded` 是预置结果队列：查不到 id 时按顺序吐一条，用于「不起真作业、只控制轮询返回」的场景。
 */
function makeJobBox(seeded) {
  const done = new Map()
  const queue = (seeded || []).slice()
  let seq = 0
  return {
    // fn(doneJob)：异步完成时调 doneJob(结果对象)，这里压成 JSON 文本进作业表
    later(fn) {
      const id = ++seq
      const finish = (result) => { done.set(id, JSON.stringify(result)) }
      try {
        fn(finish)
      } catch (e) {
        finish({ error: String((e && e.message) || e) })
      }
      return id
    },
    take(id) {
      if (done.has(id)) {
        const raw = done.get(id)
        done.delete(id)
        return raw
      }
      return queue.length ? JSON.stringify(queue.shift()) : null
    }
  }
}

// 平台 Datas：同步、失败给安全默认；stat / readdir 回 JSON 文本（与真机同形）。
// 只有这些能力：**没有写入接口**（writeFile / writeText 不存在），mkdir / rm 递归可用。
// rename 原生侧有注册，但 bridge.js 的 wrapDatas 不透出，产品代码走不到。
function makeDatas() {
  return {
    exists: (p) => fs.existsSync(p),
    stat: (p) => {
      try {
        const st = fs.statSync(p)
        return JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() })
      } catch (e) {
        return ''
      }
    },
    readdir: (p) => { try { return JSON.stringify(fs.readdirSync(p)) } catch (e) { return '[]' } },
    readText: (p) => { try { return fs.readFileSync(p, 'utf8') } catch (e) { return '' } },
    mkdir: (p) => { try { fs.mkdirSync(p, { recursive: true }) } catch (e) {} return true },
    rm: (p) => { try { fs.rmSync(p, { recursive: true, force: true }) } catch (e) {} return true },
    rename: (from, to) => { try { fs.renameSync(from, to); return true } catch (e) { return false } }
  }
}

/**
 * 原生 sqlite3 模块 shim：形状与设备上一模一样（Database 类 + prepare/bind/step/run/all/
 * columnNameList/finalize），底层用 node:sqlite 的同步实现。
 *
 * 重点还原两个真机实测事实：
 *   1) step() 返回**按列顺序的数组**，不是对象（产品代码靠 columnNameList 对齐）；
 *   2) 成功返回 0，失败返回错误信息**字符串**（不是抛异常）。
 */
export function makeSqliteShim() {
  class Statement {
    constructor(db, sql) {
      this.db = db
      this.params = []
      this.st = db.raw.prepare(sql)
    }
    async columnNameList() {
      try {
        return this.st.columns().map((c) => c.name)
      } catch (e) {
        return []
      }
    }
    async bindParameterList() {
      return []
    }
    async bind(...a) {
      this.params = a.length === 1 && Array.isArray(a[0]) ? a[0] : a
      return 0
    }
    async clearBindings() {
      this.params = []
      return 0
    }
    async reset() {
      return 0
    }
    _bind() {
      return this.params.map((v) => (v === undefined || v === null ? null : v))
    }
    async step() {
      try {
        if (!this._rows) { this._rows = this.st.all(...this._bind()); this._i = 0 }
        if (this._i >= this._rows.length) return null
        return Object.values(this._rows[this._i++])
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
    async all() {
      try {
        return this.st.all(...this._bind()).map((r) => Object.values(r))
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
    async run() {
      try {
        this.st.run(...this._bind())
        return 0
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
    async finalize() {
      return 'OK'
    }
  }
  class Database {
    constructor() {
      this.raw = null
      this.path = ''
    }
    async open(p) {
      try {
        this.path = p
        this.raw = new DatabaseSync(p)
        return 0
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
    async exec(sql) {
      try {
        this.raw.exec(sql)
        return 0
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
    async prepare(sql) {
      try {
        return new Statement(this, sql)
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
    async close() {
      try {
        if (this.raw) this.raw.close()
        this.raw = null
        return 'OK'
      } catch (e) {
        return String((e && e.message) || e)
      }
    }
  }
  return { Database }
}

/**
 * 造一份假原生桥。
 *
 * @param {object} [opts]
 * @param {string} [opts.shDir]   Shell 命令脚本落点，缺省在系统临时目录新建一个
 * @param {boolean} [opts.shell]   false 则不提供 Shell 命名空间（默认提供）
 * @param {boolean} [opts.fetch]   false 则不提供 Fetch（默认提供：空响应、下载必失败）
 * @param {boolean} [opts.datas]   false 则不提供 Datas（默认提供：真 fs）
 * @param {object|false} [opts.dbase] 换一份 sqlite shim（如 makeSqliteShim() 的结果）；false 则不给
 * @param {object[]} [opts.results]    预置的 takeResult 队列（查不到 job id 时按顺序吐）
 * @returns {{ mod: object, shDir: string, execCount: () => number }}
 *          mod 直接赋给 globalThis.__bridge_mod；execCount 给「全程 N 次 fork」这类断言用
 */
export function makeFakeBridge(opts) {
  const o = opts || {}
  const box = makeJobBox(o.results)
  const shDir = o.shDir ? String(o.shDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'bpncm-fakebridge-'))
  fs.mkdirSync(shDir, { recursive: true })
  const traceFile = path.join(shDir, 'trace.log')
  let execCount = 0
  let shSeq = 0

  const mod = { takeResult: (id) => box.take(id) }

  if (o.shell !== false) {
    mod.Shell = {
      // 命令落到临时脚本再执行：避免在「拼命令行」这一层引入与设备不同的转义语义。
      // 真机一次 exec = 一次 fork（92~139ms），这里的 execCount 就用来钉「某段逻辑不许 fork」。
      exec: (cmd, timeoutMs, maxBuffer) => box.later(function (finish) {
        execCount++
        const file = path.join(shDir, 'cmd' + (++shSeq) + '.sh')
        fs.writeFileSync(file, cmd, 'utf8')
        // DSH_SELFTEST_TRACE=1：按执行顺序留一份命令流水，沙箱里的 .sh 文件翻起来太散
        if (process.env.DSH_SELFTEST_TRACE) fs.appendFileSync(traceFile, '=== ' + file + ' ===\n' + cmd + '\n')
        cpExec('bash "' + file + '"', {
          maxBuffer: maxBuffer || 8 << 20,
          timeout: timeoutMs || 15000
        }, function (err, stdout, stderr) {
          finish({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', stderr: stderr || '' })
        })
      })
    }
  }

  // 平台没有「连外网」这回事：请求回空响应（status 0），下载一律失败 —— 与设备未起 logserver 等价
  if (o.fetch !== false) {
    mod.Fetch = {
      request: () => box.later((finish) => finish({ status: 0, headers: '', body: '' })),
      download: () => box.later((finish) => finish({ ok: false, error: '假通道不落文件' }))
    }
  }

  if (o.datas !== false) mod.Datas = makeDatas()

  const dbase = o.dbase === undefined ? makeSqliteShim() : o.dbase
  if (dbase !== false) mod.Dbase = dbase

  return {
    mod,
    shDir,
    execCount: () => execCount
  }
}
