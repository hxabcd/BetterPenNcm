#!/usr/bin/env python3
"""模拟器（appx）的 PC 侧服务：一个进程、一个端口，按路径前缀分三块。

appx 有三个缺口，每个都要 PC 代劳。以前是三个脚本三个端口（8897/8898/8899），
现在合并成同一进程的三条路径——它们都是回环、都只服务一个用户，拆开只是历史原因。

    /input/*   文本输入通道    appx 没有 `global` 裸模块，输入法拉不起来
    /fetch/*   HTTPS 代发      appx 的 libcurl 没编进 TLS，https 一律 errorCode:1
    /sql/*     SQLite          appx 侧客户端只转发，真库在 PC 上（.sim-data/ 落盘）

三块的实现分别是 `sim_server_input.py` / `sim_server_fetch.py` / `sim_server_sql.py`；
本文件只负责 HTTP 外壳、请求体拆包与 `/stats` 汇总。

日志服务不在这里：它要绑 0.0.0.0 给真机用（`BPNCM_LOG_SRV=http://<PC>:8888/log`），
单独一个 `scripts/logserver.py`。

用法（`devctl sim start --mock` 会自动拉起，无需手动）：
    python scripts/sim_server.py              # 默认 127.0.0.1:8899
    python scripts/sim_server.py --port 9000

浏览器打开 http://127.0.0.1:8899/ 就是输入页面；
排查现场看 http://127.0.0.1:8899/stats（输入 trace + 代发流水 + SQL 计数，一次看全）。
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

# Windows 控制台默认 GBK：中文提示与中文输入都会炸，这里强制 UTF-8
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

import sim_server_fetch as fetch_mod  # noqa: E402 - 依赖上面的 UTF-8 重配
import sim_server_input as input_mod  # noqa: E402
import sim_server_sql as sql_mod  # noqa: E402

STARTED = time.time()
_paths: dict[str, int] = {}
_paths_lock = threading.Lock()


def _count(path: str) -> None:
    with _paths_lock:
        _paths[path] = _paths.get(path, 0) + 1


def unwrap(raw: bytes) -> bytes:
    """请求体 → 原始字节。

    appx 的 jsapi.http 只发对象体（传字符串时 Content-Length 恒 0），所以 api-mock 把
    原样字符串包成 {"__simBody": "...", "__ct": "..."}；被编成 form 时是
    `__ct=..&__simBody=..`。两种都拆。没有包装体就原样返回（SQL 的 JSON 体走这条）。
    """
    if raw[:1] not in (b"{", b"_"):
        return raw
    text = raw.decode("utf-8", errors="replace")
    try:
        obj = json.loads(text)
        if isinstance(obj, dict) and "__simBody" in obj:
            return str(obj.get("__simBody") or "").encode("utf-8")
        return raw
    except ValueError:
        got = parse_qs(text).get("__simBody")
        return got[0].encode("utf-8") if got else raw


class Handler(BaseHTTPRequestHandler):
    # HTTP/1.1 + 始终带 Content-Length：bridge 的轮询频率高，keep-alive 省一次握手
    protocol_version = "HTTP/1.1"

    # 日志只留错误：页面每 400ms 轮询一次，打全量会刷屏
    def log_message(self, fmt, *args):  # noqa: D401 - 覆盖基类
        pass

    def send_bytes(self, code: int, body: bytes, ctype: str = "text/plain; charset=utf-8") -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # 浏览器页面与 appx 都是本机，放开跨源免得被拦
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_text(self, code: int, text: str, ctype: str = "text/plain; charset=utf-8") -> None:
        self.send_bytes(code, text.encode("utf-8"), ctype)

    def send_json(self, code: int, obj) -> None:
        self.send_bytes(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                        "application/json; charset=utf-8")

    def _read_body(self) -> bytes:
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        return self.rfile.read(n) if n > 0 else b""

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        _count(u.path)
        if u.path == "/stats":
            self._stats()
            return
        for mod in (fetch_mod, sql_mod, input_mod):
            if mod.handle(self, u, b"", unwrap):
                return
        self.send_text(404, "not found")

    def do_POST(self):
        u = urlparse(self.path)
        _count(u.path)
        raw = self._read_body()
        for mod in (fetch_mod, sql_mod, input_mod):
            if mod.handle(self, u, raw, unwrap):
                return
        self.send_text(404, "not found")

    def do_PUT(self):
        u = urlparse(self.path)
        _count(u.path)
        raw = self._read_body()
        for mod in (fetch_mod, sql_mod, input_mod):
            if mod.handle(self, u, raw, unwrap):
                return
        self.send_text(404, "not found")

    def _stats(self) -> None:
        with _paths_lock:
            paths = dict(_paths)
        self.send_json(200, {
            "uptime_s": round(time.time() - STARTED, 1),
            "paths": paths,
            "input": input_mod.snapshot(),
            "fetch": fetch_mod.snapshot(),
            "sql": sql_mod.snapshot(),
        })


def main() -> int:
    ap = argparse.ArgumentParser(description="模拟器 PC 侧服务（输入 / HTTPS 代发 / SQLite）")
    ap.add_argument("--port", type=int, default=8899)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    base = f"http://{args.host}:{args.port}"
    print(f"模拟器服务已启动： {base}/")
    print(f"  输入页面   {base}/          （应用点开输入框后在这里打字）")
    print(f"  现场汇总   {base}/stats")
    print(f"  HTTPS 代发 {base}/fetch/proxy?url=…   SQLite {base}/sql/*")
    print(f"  SQL 库文件 {sql_mod.DATA_DIR}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        sql_mod.close_all()
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
