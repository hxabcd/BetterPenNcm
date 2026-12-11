"""SQLite：把 mock 的 Dbase 接到 PC 上的真 sqlite3。

为什么不在 JS 里做（原 `api-mock/sqlmock.js` 的内存子集）：db.js 对 Dbase 的每个调用
**都是 await 的**（open / exec / prepare / bind / run / all / columnNameList / finalize），
没有同步约束，所以整层可以放到进程外。换成真 sqlite3 之后：

  * 真 SQL（子集解析器没覆盖到的语句不再「改不动」）；
  * **数据落盘**：重启模拟器后登录态、设置、索引都还在（内存版一重启就清空）；
  * 索引批量写入本来就是 `exec('BEGIN; ... COMMIT;')` 一次往返，比在 JS 里逐条正则解析还快。

库文件落在项目根 `.sim-data/`（按设备侧 basename 命名：`state.db` / `index.db`）。

接口（都是 POST + JSON）：
    /sql/open      {name, path}       按 name 打开库（path 只取 basename）
    /sql/exec      {name, sql}        多语句脚本，返回 {ok} / {error}
    /sql/prepare   {name, sql}        返回 {id}
    /sql/bind      {id, params}
    /sql/run       {id}               {ok} / {error}
    /sql/all       {id}               {rows, cols}
    /sql/columns   {id}               {cols}
    /sql/finalize  {id}
"""

from __future__ import annotations

import base64
import json
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parent.parent / ".sim-data"

_lock = threading.Lock()
_conns: dict[str, sqlite3.Connection] = {}
_stmts: dict[int, dict] = {}
_seq = 0
_calls = 0
_errors = 0


def snapshot() -> dict:
    with _lock:
        files = {}
        for f in DATA_DIR.glob("*.db*"):
            try:
                files[f.name] = f.stat().st_size
            except OSError:
                pass
        return {
            "calls": _calls,
            "errors": _errors,
            # 连接对象不可序列化，这里只报库名
            "dbs": {k: "open" for k in _conns},
            "files": files,
            "stmts": len(_stmts),
        }


def _conn(name: str) -> sqlite3.Connection:
    c = _conns.get(name)
    if c is None:
        raise KeyError("库 %s 还没 open" % name)
    return c


def _cell(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "b64:" + base64.b64encode(bytes(v)).decode("ascii")
    return v


def _rows_of(cur) -> tuple[list, list]:
    cols = [d[0] for d in (cur.description or [])]
    data = [[_cell(v) for v in row] for row in (cur.fetchall() or [])]
    return data, cols


def _do(path: str, body: dict) -> dict:
    """一条 SQL 操作。path 已去掉 /sql 前缀（如 '/open'）。"""
    global _seq
    with _lock:
        if path == "/open":
            name = str(body.get("name") or "")
            raw = str(body.get("path") or "sim.db")
            file = DATA_DIR / Path(raw).name
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            if name in _conns:
                return {"ok": True, "file": str(file), "reused": True}
            conn = sqlite3.connect(str(file), check_same_thread=False, isolation_level=None)
            conn.execute("PRAGMA journal_mode=WAL")
            _conns[name] = conn
            return {"ok": True, "file": str(file)}

        if path == "/exec":
            try:
                _conn(str(body.get("name"))).executescript(str(body.get("sql") or ""))
                return {"ok": True}
            except Exception as e:  # noqa: BLE001 - SQL 错误要原样回给应用
                raise RuntimeError(str(e)) from e

        if path == "/prepare":
            name = str(body.get("name"))
            _conn(name)  # 库不存在就报错
            _seq += 1
            _stmts[_seq] = {"name": name, "sql": str(body.get("sql") or ""),
                            "params": [], "cols": []}
            return {"id": _seq}

        if path in ("/bind", "/run", "/all", "/columns", "/finalize"):
            sid = int(body.get("id") or 0)
            st = _stmts.get(sid)
            if st is None:
                raise KeyError("语句 %s 不存在" % sid)
            if path == "/bind":
                st["params"] = [None if v is None else v for v in (body.get("params") or [])]
                return {"ok": True}
            if path == "/finalize":
                _stmts.pop(sid, None)
                return {"ok": True}
            if path == "/columns":
                return {"cols": st["cols"]}
            cur = _conn(st["name"]).cursor()
            try:
                cur.execute(st["sql"], st["params"])
                st["cols"] = [d[0] for d in (cur.description or [])]
                if path == "/all":
                    data, cols = _rows_of(cur)
                    return {"rows": data, "cols": cols}
                return {"ok": True, "rowcount": cur.rowcount}
            except Exception as e:  # noqa: BLE001
                raise RuntimeError(str(e)) from e
            finally:
                cur.close()

        raise KeyError("未知路径 " + path)


def handle(handler: BaseHTTPRequestHandler, u, raw: bytes, unwrap) -> bool:
    """SQL 的 GET/POST；命中返回 True（响应已发出）。"""
    global _calls, _errors
    if not u.path.startswith("/sql/"):
        return False
    if handler.command != "POST":
        handler.send_json(200, {"ok": True, "hint": "SQL 流水见 /stats"})
        return True

    try:
        body = json.loads(unwrap(raw).decode("utf-8") or "{}")
        if not isinstance(body, dict):
            body = {}
    except (ValueError, UnicodeDecodeError):
        handler.send_json(400, {"error": "body 不是 JSON"})
        return True

    started = time.time()
    try:
        out = _do(u.path[4:], body)
        _calls += 1
    except Exception as e:  # noqa: BLE001 - 一律变成应用侧可读的 error 文本
        _calls += 1
        _errors += 1
        out = {"error": "%s: %s" % (type(e).__name__, e)}
    out["ms"] = int((time.time() - started) * 1000)
    handler.send_json(200, out)
    return True


def close_all() -> None:
    for c in _conns.values():
        try:
            c.close()
        except Exception:  # noqa: BLE001
            pass
