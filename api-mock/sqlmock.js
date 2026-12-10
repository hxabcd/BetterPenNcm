// 内存版 SQLite 子集（api-mock 用；只有 --mock 构建才存在）。
//
// 为什么需要它：模拟器没有原生桥，import('bridge') 必然失败；而 db.js 的读写全走
// `Database / Statement`。这个文件只做一件事——**认 db.js 发来的那几种语句形状**，
// 在内存表上执行。不接 SQL 引擎：db.js 注释里写明值都过 q()/num() 拼成字面量，
// 形状是封闭的，认得出的就照做，认不出的写语句「成功但不动数据」。
//
// 支持（db.js 实际用到的全部）：
//   PRAGMA / CREATE / DROP / BEGIN / COMMIT / ROLLBACK / SAVEPOINT / RELEASE   吞掉
//   INSERT [OR IGNORE|OR REPLACE] INTO t (cols) VALUES (...)                  按主键 upsert
//   UPDATE t SET c = v[, ...] WHERE ...                                       改匹配行
//   DELETE FROM t [WHERE ...]                                                 删匹配行
//   SELECT <cols|*> FROM t [WHERE ...]                                        出行 + 列名
//   WHERE：`col = v` / `col <> v` / `col IN (v,...)`，AND 连接
// 不支持：事务语义、WAL、索引、类型亲和、表达式列、ORDER BY/LIMIT（db.js 不用）。
//
// 与 sqlmock 里 tables 的约定：行是普通对象（列名 → 值）；SELECT 时按列序压成数组
// （宿主 sqlite3 的 step() 就是按列顺序回数组，db.js 的 toObjects 靠 columnNameList 还原）。

// 表结构照抄 db.js 的两份 DDL；列序即 SELECT * 的列序
const SCHEMA = {
  album: { cols: ['id', 'name', 'cover', 'pub'], pk: ['id'] },
  artist: { cols: ['id', 'name', 'avatar', 'av_at'], pk: ['id'] },
  track: {
    cols: ['id', 'name', 'alias', 'album_id', 'duration', 'pub', 'track_no', 'disc', 'pop', 'fee', 'cover', 'dl_origin', 'added_at'],
    pk: ['id']
  },
  track_artist: { cols: ['track_id', 'artist_id', 'ord'], pk: ['track_id', 'artist_id'] },
  playlist: { cols: ['id', 'name', 'cover', 'creator', 'track_cnt', 'base_ids', 'remote_ids', 'pulled_at'], pk: ['id'] },
  playlist_track: { cols: ['playlist_id', 'track_id', 'ord'], pk: ['playlist_id', 'track_id'] },
  kv: { cols: ['k', 'v', 't'], pk: ['k'] },
  track_meta: { cols: ['id', 'kind', 'v', 't'], pk: ['id', 'kind'] },
  track_lyric: { cols: ['id', 'v', 't'], pk: ['id'] }
}

const tables = {}
const TABLE_NAMES = Object.keys(SCHEMA)
for (let i = 0; i < TABLE_NAMES.length; i++) {
  const n = TABLE_NAMES[i]
  tables[n] = { cols: SCHEMA[n].cols, pk: SCHEMA[n].pk, rows: [] }
}

// 每次改数据后通知（持久化用；bridge.js 挂 debounce 落 storage）
let changeHook = null
export function onChange(cb) {
  changeHook = cb
}
function mutate() {
  if (changeHook) {
    try {
      changeHook()
    } catch (e) {}
  }
}

// 按逗号切，跳过单引号内的逗号（歌名/歌词里都有）
function splitList(text) {
  const out = []
  let cur = ''
  let quote = false
  const s = String(text || '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === "'") {
        if (s[i + 1] === "'") { cur += "'"; i++ } else quote = false
      }
      continue
    }
    if (ch === "'") { quote = true; cur += ch; continue }
    if (ch === ',') { out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

// 按分号切语句，同样跳过字符串字面量里的分号
function splitStatements(text) {
  const out = []
  let cur = ''
  let quote = false
  const s = String(text || '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === "'") {
        if (s[i + 1] === "'") { cur += "'"; i++ } else quote = false
      }
      continue
    }
    if (ch === "'") { quote = true; cur += ch; continue }
    if (ch === ';') {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

// SQL 字面量 → JS 值：'..'（内部 '' 转义）/ 数字 / NULL
function parseValue(tok) {
  const s = String(tok === undefined ? '' : tok).trim()
  if (!s) return null
  if (s.charAt(0) === "'" && s.charAt(s.length - 1) === "'") return s.slice(1, -1).replace(/''/g, "'")
  if (/^NULL$/i.test(s)) return null
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s
}

// 值回写成 SQL 字面量（绑定参数替换用）
function encodeValue(v) {
  if (v === undefined || v === null) return 'NULL'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? '1' : '0'
  return "'" + String(v).replace(/'/g, "''") + "'"
}

// `?` 站位替换（引号内的 ? 不动）；参数不够就留原样
function bindParams(sql, params) {
  if (!params || !params.length) return String(sql || '')
  const s = String(sql || '')
  let out = ''
  let quote = false
  let k = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      out += ch
      if (ch === "'") {
        if (s[i + 1] === "'") { out += "'"; i++ } else quote = false
      }
      continue
    }
    if (ch === "'") { quote = true; out += ch; continue }
    if (ch === '?' && k < params.length) { out += encodeValue(params[k]); k++; continue }
    out += ch
  }
  return out
}

function sameVal(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined
  if (b === null || b === undefined) return false
  return String(a) === String(b)
}

function pkOf(table, row) {
  const t = tables[table]
  if (!t || !t.pk.length) return null
  const parts = []
  for (let i = 0; i < t.pk.length; i++) parts.push(String(row[t.pk[i]]))
  return parts.join('\u0001')
}

function findRow(table, row) {
  const key = pkOf(table, row)
  if (key === null) return -1
  const rows = tables[table].rows
  for (let i = 0; i < rows.length; i++) if (pkOf(table, rows[i]) === key) return i
  return -1
}

// WHERE 求值：col = v / col <> v / col IN (…)，AND 连接。认不出的项按「不匹配」处理
function whereMatch(row, where) {
  const w = String(where || '').trim()
  if (!w) return true
  const parts = w.split(/\s+AND\s+/i)
  for (let i = 0; i < parts.length; i++) if (!termMatch(row, parts[i])) return false
  return true
}

function termMatch(row, term) {
  let m = String(term).match(/^\s*(\w+)\s+IN\s*\(([^)]*)\)\s*$/i)
  if (m) {
    const vals = splitList(m[2])
    for (let i = 0; i < vals.length; i++) if (sameVal(row[m[1]], parseValue(vals[i]))) return true
    return false
  }
  m = String(term).match(/^\s*(\w+)\s*(<>|!=|=|==)\s*(.+?)\s*$/i)
  if (m) {
    const eq = sameVal(row[m[1]], parseValue(m[3]))
    return m[2] === '=' || m[2] === '==' ? eq : !eq
  }
  return false
}

function doInsert(table, colTokens, valTokens, mode) {
  const t = tables[table]
  if (!t) return
  const cols = []
  for (let i = 0; i < colTokens.length; i++) cols.push(String(colTokens[i]).trim())
  const vals = []
  for (let i = 0; i < valTokens.length; i++) vals.push(parseValue(valTokens[i]))
  if (cols.length !== vals.length) return // 列数对不上：真库会报错，这里保持「没写进去」
  const row = {}
  for (let i = 0; i < cols.length; i++) row[cols[i]] = vals[i]
  const at = findRow(table, row)
  if (at >= 0) {
    if (mode === 'OR IGNORE') return
    t.rows[at] = row
    return
  }
  t.rows.push(row)
}

function doUpdate(table, setText, where) {
  const t = tables[table]
  if (!t) return
  const pairs = splitList(setText)
  const sets = []
  for (let i = 0; i < pairs.length; i++) {
    const m = pairs[i].match(/^\s*(\w+)\s*=\s*(.+?)\s*$/i)
    if (m) sets.push({ col: m[1], val: parseValue(m[2]) })
  }
  for (let i = 0; i < t.rows.length; i++) {
    const row = t.rows[i]
    if (!whereMatch(row, where)) continue
    for (let j = 0; j < sets.length; j++) row[sets[j].col] = sets[j].val
  }
}

function doDelete(table, where) {
  const t = tables[table]
  if (!t) return
  const keep = []
  for (let i = 0; i < t.rows.length; i++) if (!whereMatch(t.rows[i], where)) keep.push(t.rows[i])
  t.rows = keep
}

function doSelect(sql) {
  const m = String(sql).match(/^SELECT\s+(.+?)\s+FROM\s+(\w+)\s*(?:WHERE\s+([\s\S]+))?$/i)
  if (!m) return null
  const t = tables[String(m[2]).toLowerCase()]
  if (!t) return null
  const star = m[1].trim()
  let cols
  if (star === '*') cols = t.cols.slice()
  else {
    cols = []
    const list = splitList(star)
    for (let i = 0; i < list.length; i++) cols.push(String(list[i]).trim())
  }
  const rows = []
  for (let i = 0; i < t.rows.length; i++) {
    if (!whereMatch(t.rows[i], m[3])) continue
    const arr = []
    for (let j = 0; j < cols.length; j++) arr.push(t.rows[i][cols[j]])
    rows.push(arr)
  }
  return { cols: cols, rows: rows }
}

// 执行一条语句；返回 {cols, rows}（SELECT）或 ''（写 / 无效果 / 认不出）
function execOne(sql) {
  const s = String(sql || '').trim()
  if (!s) return ''
  const head = s.toUpperCase()
  if (/^(PRAGMA|CREATE|DROP|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/.test(head)) return ''
  if (/^SELECT\b/.test(head)) return doSelect(s) || ''
  let m = s.match(/^INSERT\s+(?:OR\s+(IGNORE|REPLACE)\s+)?INTO\s+(\w+)\s*\(([^)]*)\)\s*VALUES\s*\(([\s\S]*)\)$/i)
  if (m) {
    doInsert(String(m[2]).toLowerCase(), splitList(m[3]), splitList(m[4]), (m[1] || '').toUpperCase())
    mutate()
    return ''
  }
  m = s.match(/^UPDATE\s+(\w+)\s+SET\s+([\s\S]+?)\s+WHERE\s+([\s\S]+)$/i)
  if (m) {
    doUpdate(String(m[1]).toLowerCase(), m[2], m[3])
    mutate()
    return ''
  }
  m = s.match(/^DELETE\s+FROM\s+(\w+)\s*(?:WHERE\s+([\s\S]+))?$/i)
  if (m) {
    doDelete(String(m[1]).toLowerCase(), m[2])
    mutate()
    return ''
  }
  return ''
}

// 一段 SQL（可含多条语句 / 绑定参数）→ 最后一条 SELECT 的结果
function runText(text, params) {
  const stmts = splitStatements(bindParams(text, params))
  let last = ''
  for (let i = 0; i < stmts.length; i++) {
    const r = execOne(stmts[i])
    if (r && typeof r === 'object') last = r
  }
  return last
}

// ---------- 快照（bridge.js 用它把库落进 jsapi.storage） ----------

export function snapshot(names) {
  const out = {}
  for (let i = 0; i < names.length; i++) out[names[i]] = tables[names[i]].rows
  return out
}

export function restore(names, obj) {
  if (!obj || typeof obj !== 'object') return
  for (let i = 0; i < names.length; i++) {
    const rows = obj[names[i]]
    if (rows && rows.length) tables[names[i]].rows = rows
  }
}

// ---------- sqlite3 形状的 Database / Statement ----------

function Statement(sql) {
  this._sql = sql
  this._params = null
  this._res = null
}

Statement.prototype.bind = function () {
  // 三种形态都收：bind(1, 'x') / bind([...]) / bind({':a': ...}) → 统一成位置数组
  const args = Array.prototype.slice.call(arguments)
  if (args.length === 1 && Array.isArray(args[0])) this._params = args[0]
  else if (args.length === 1 && args[0] && typeof args[0] === 'object') {
    const o = args[0]
    this._params = Object.keys(o).map(function (k) { return o[k] })
  } else this._params = args
  return 0
}

Statement.prototype.run = function () {
  runText(this._sql, this._params)
  return 0
}

Statement.prototype.all = function () {
  if (!this._res) {
    const r = runText(this._sql, this._params)
    this._res = r && typeof r === 'object' ? r : { cols: [], rows: [] }
  }
  return this._res.rows
}

Statement.prototype.step = function () {
  return this.all().shift() || null
}

Statement.prototype.columnNameList = function () {
  this.all()
  return this._res.cols
}

Statement.prototype.finalize = function () {
  return 'OK'
}

export function Database() {}

Database.prototype.open = function () {
  return 0
}

Database.prototype.exec = function (text) {
  runText(text)
  return 0
}

Database.prototype.prepare = function (sql) {
  return new Statement(sql)
}

Database.prototype.close = function () {
  return 'OK'
}
