#!/usr/bin/env python3
"""模拟器的 SQLite 服务：把 `bridge` 的 Dbase 换到 PC 上的真 sqlite3。

为什么不用 JS 内存实现（原 `api-mock/sqlmock.js`）：db.js 对 Dbase 的每个调用**都是 await 的**
（open / exec / prepare / bind / run / all / columnNameList / finalize），没有同步约束，
所以完全可以走后端；换成真 sqlite3 之后：

  * 真 SQL（子集解析器没覆盖到的语句不再「改不动」）；
  * **数据落盘**：重启模拟器后登录态、设置、索引都还在（内存版一重启就清空）；
  * 索引批量写入本来就是 `exec('BEGIN; ... COMMIT;')` 一次往返，比在 JS 里逐条正则解析还快。

库文件落在项目根的 `.sim-data/`（按设备侧 basename 命名：`state.db` / `index.db`）。

用法（`devctl sim start --mock` 会自动拉起）：
    python scripts/sim_sql_server.py            # 默认 8897

接口（都是 POST + JSON）：
    /open      {name, path}       按 name 打开库（path 只取 basename）
    /exec      {name, sql}        多语句脚本，返回 {ok} / {error}
    /prepare   {name, sql}        返回 {id}
    /bind      {id, params}
    /run       {id}               {ok} / {error}
    /all       {id}               {rows, cols}
    /columns   {id}               {cols}
    /finalize  {id}
    /stats     GET                计数 + 各库文件大小
"""

from __future__ import annotations

import argparse
import base64
import json
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

DATA_DIR = Path(__file__).resolve().parent.parent / ".sim-data"

_lock = threading.Lock()
_conns: dict[str, sqlite3.Connection] = {}
_stmts: dict[int, dict] = {}
_seq = 0
_calls = 0
_errors = 0


def _conn(name: str) -> sqlite3.Connection:
    c = _conns.get(name)
    if c is None:
        raise KeyError("库 %s 还没 open" % name)
    return c


def _cell(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "b64:" + base64.b64encode(bytes(v)).decode("ascii")
    return v


def _rows(cur) -> tuple[list, list]:
    cols = [d[0] for d in (cur.description or [])]
    data = [[_cell(v) for v in row] for row in (cur.fetchall() or [])]
    return data, cols


def _do(path: str, body: dict) -> dict:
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
            _stmts[_seq] = {"name": name, "sql": str(body.get("sql") or ""), "params": [],
                            "cols": []}
            return {"id": _seq}

        if path in ("/bind", "/run", "/all", "/columns", "/finalize"):
            sid = int(body.get("id") or 0)
            st = _stmts.get(sid)
            if st is None:
                raise KeyError("语句 %s 不存在" % sid)
            if path == "/bind":
                p = body.get("params") or []
                st["params"] = [None if v is None else v for v in p]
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
                    data, cols = _rows(cur)
                    return {"rows": data, "cols": cols}
                return {"ok": True, "rowcount": cur.rowcount}
            except Exception as e:  # noqa: BLE001
                raise RuntimeError(str(e)) from e
            finally:
                cur.close()

        raise KeyError("未知路径 " + path)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: D401
        pass

    def _send(self, code: int, obj) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path.rstrip("/") not in ("/stats", ""):
            self._send(200, {"ok": True})
            return
        with _lock:
            files = {}
            for f in DATA_DIR.glob("*.db*"):
                files[f.name] = f.stat().st_size
            self._send(200, {
                "calls": _calls,
                "errors": _errors,
                "dbs": {k: str(v) for k, v in _conns.items()},
                "files": files,
                "stmts": len(_stmts),
            })

    def do_POST(self):
        global _calls, _errors
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except Exception:  # noqa: BLE001
            self._send(400, {"error": "body 不是 JSON"})
            return
        started = time.time()
        try:
            out = _do(self.path, body)
            _calls += 1
        except Exception as e:  # noqa: BLE001 - 一律变成应用侧可读的 error 文本
            _calls += 1
            _errors += 1
            out = {"error": "%s: %s" % (type(e).__name__, e)}
        out["ms"] = int((time.time() - started) * 1000)
        self._send(200, out)


def main() -> int:
    ap = argparse.ArgumentParser(description="模拟器 SQLite 服务")
    ap.add_argument("--port", type=int, default=8897)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"SQLite 服务已启动： http://{args.host}:{args.port}/")
    print(f"  库文件目录： {DATA_DIR}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        for c in _conns.values():
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
