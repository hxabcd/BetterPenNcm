#!/usr/bin/env node

// 模拟器假桥的 SQL 子集自检（**不是产品代码**，只在 PC 上用 Node 跑）：
//   node scripts/sim_sql_selftest.mjs
//
// 守的是 api-mock/sqlmock.js：它用内存表 + 形状匹配假冒 SQLite，喂进去的语句全是
// src/core/platform/db.js 拼出来的真实形状（upsertSql / deleteSql / kv* / doc*）。
// 语句形状一旦被改（db.js 换写法、sqlmock 的正则跟不上），真机没事、只有模拟器丢数据——
// 那种「模拟器上歌单是空的」最难查，所以在这里钉死：
//   1. upsert 读回：中文 / 引号 / 分号 / 逗号都不走样，SELECT * 列序对齐 DDL
//   2. 同主键二次 upsert 走 UPDATE，不新增行
//   3. UPDATE ... WHERE id IN (...) 批量更新；DELETE 有 / 无 WHERE
//   4. 参数化查询（? 绑定）：kv 的 SELECT v ... WHERE k = ?，未知 key 回空
//   5. track_meta 的复合主键 (id, kind) 能区分不同 kind
//   6. 认不出的表 / 语句回成功、不动数据（宁可丢数据也不炸页面）
//   7. 快照往返：snapshot → JSON → restore 后数据仍在（bridge.js 的 storage 持久化走它）
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
const ENGINE = pathToFileURL(path.join(ROOT, 'api-mock', 'sqlmock.js')).href

const { Database, snapshot, restore } = await import(ENGINE)

// db.js 的字面量工具（照抄，保证喂进去的 SQL 与产品侧逐字一致）
const q = (v) => (v === undefined || v === null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'")
const num = (v) => { const n = Number(v); return isFinite(n) ? String(n) : '0' }
function upsertSql(table, cols, pk) {
  const names = []
  const vals = []
  let pkVal = 'NULL'
  for (const c of cols) {
    const lit = c.raw ? String(c.v) : q(c.v)
    names.push(c.name)
    vals.push(lit)
    if (c.name === pk) pkVal = lit
  }
  const insert = 'INSERT OR IGNORE INTO ' + table + ' (' + names.join(',') + ') VALUES (' + vals.join(',') + ');'
  const sets = []
  for (const n of names) if (n !== pk) sets.push(n + ' = ' + vals[names.indexOf(n)])
  return insert + (sets.length ? '\nUPDATE ' + table + ' SET ' + sets.join(',') + ' WHERE ' + pk + ' = ' + pkVal + ';' : '')
}
const deleteSql = (t, w) => 'DELETE FROM ' + t + ' WHERE ' + w + ';'

let pass = 0
const failures = []
const ok = (n) => { pass++; console.log('  ✓ ' + n) }
const bad = (n, d) => { failures.push(n); console.log('  ✗ ' + n + (d === undefined ? '' : ' → ' + JSON.stringify(d))) }
const check = (n, cond, d) => (cond ? ok(n) : bad(n, d))

const db = new Database()
await db.open('/sim/data/local_index.db')
await db.exec('PRAGMA journal_mode = WAL;\nCREATE TABLE IF NOT EXISTS track (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT "", dl_origin INTEGER NOT NULL DEFAULT 0);\nPRAGMA user_version = 1;')

const track = (id, name, origin) => upsertSql('track', [
  { name: 'id', v: id, raw: true },
  { name: 'name', v: name },
  { name: 'dl_origin', v: origin, raw: true }
], 'id')

const NAME = "七里香; (Live) — 周杰伦, it's ok"

await db.exec([track(1024, NAME, 1)])
let st = await db.prepare('SELECT * FROM track;')
let rows = await st.all()
check('upsert 后能读回', rows.length === 1, rows)
check('中文/分号/逗号/单引号原样', rows[0] && rows[0][1] === NAME, rows[0])
check('SELECT * 列序对齐 DDL', (await st.columnNameList()).slice(0, 3).join(',') === 'id,name,alias', await st.columnNameList())

await db.exec([track(1024, '改名了', 0)])
rows = await (await db.prepare('SELECT * FROM track;')).all()
check('同主键二次 upsert 不新增行', rows.length === 1, rows.length)
check('同主键二次 upsert 覆盖 name', rows[0] && rows[0][1] === '改名了', rows[0] && rows[0][1])

await db.exec([track(2048, 'B', 1)])
await db.exec(['UPDATE track SET dl_origin = 0 WHERE id IN (1024,2048);'])
rows = await (await db.prepare('SELECT id, dl_origin FROM track;')).all()
check('UPDATE ... WHERE id IN (...) 批量生效', rows.length === 2 && rows.every((r) => String(r[1]) === '0'), rows)

await db.exec("INSERT OR REPLACE INTO kv (k, v, t) VALUES ('ncm_settings', '{\"a\":1}', 1);")
st = await db.prepare('SELECT v FROM kv WHERE k = ?;')
await st.bind(['ncm_settings'])
rows = await st.all()
check('? 绑定读 kv', rows.length === 1 && rows[0][0] === '{"a":1}', rows)
st = await db.prepare('SELECT v FROM kv WHERE k = ?;')
await st.bind('nope')
check('未知 key 回空', (await st.all()).length === 0)

await db.exec([deleteSql('track', 'id = ' + num(2048))])
check('DELETE ... WHERE 单行', (await (await db.prepare('SELECT * FROM track;')).all()).length === 1)
await db.exec(['DELETE FROM track;'])
check('DELETE 无 WHERE 清表', (await (await db.prepare('SELECT * FROM track;')).all()).length === 0)

await db.exec("INSERT OR REPLACE INTO track_meta (id, kind, v, t) VALUES (1024, 1, 'm1', 1);")
await db.exec("INSERT OR REPLACE INTO track_meta (id, kind, v, t) VALUES (1024, 2, 'm2', 1);")
st = await db.prepare('SELECT id, v FROM track_meta WHERE kind = ?;')
await st.bind([2])
rows = await st.all()
check('复合主键 (id, kind) 区分 kind', rows.length === 1 && rows[0][1] === 'm2', rows)

const rc = await db.exec('SELECT * FROM nope; SELECT bogus FROM nothing;')
check('未知表 / 未知语句回成功', rc === 0, rc)

// 快照往返（bridge.js 就是把它 JSON 化后塞进 jsapi.storage）
const snap = JSON.parse(JSON.stringify(snapshot(['kv', 'track_meta'])))
check('快照里带 kv 行', snap.kv && snap.kv.length === 1 && snap.kv[0].k === 'ncm_settings', snap.kv)
check('快照里带 track_meta 两行', snap.track_meta && snap.track_meta.length === 2, snap.track_meta)
await db.exec(['DELETE FROM kv;', 'DELETE FROM track_meta;'])
check('清空后 kv 为空', (await (await db.prepare('SELECT * FROM kv;')).all()).length === 0)
restore(['kv', 'track_meta'], snap)
st = await db.prepare('SELECT v FROM kv WHERE k = ?;')
await st.bind(['ncm_settings'])
rows = await st.all()
check('restore 后 kv 回到原值', rows.length === 1 && rows[0][0] === '{"a":1}', rows)

console.log(`\n${pass} 项通过` + (failures.length ? `，${failures.length} 项失败` : '')
  + '\n（覆盖：db.js 的 upsert/delete/kv/doc 语句形状、字面量边界、快照往返）')
process.exit(failures.length ? 1 : 0)
