#!/usr/bin/env python3
"""模拟器的 HTTPS 代发代理：appx 的 `jsapi.http` 没有 TLS，https 一律发不出去。

实测（mock 构建的 Fetch 把每条请求都打到输入服务的 /log）：

    [fetch] → GET https://music.163.com/api/search/get/web?s=miku...
    [fetch] ← 失败 curl curl_easy_perform failed, errorCode: 1     # CURLE_UNSUPPORTED_PROTOCOL

也就是 appx 里的 libcurl 没编进 https，网易云的所有接口都发不出去。PC 侧开这个代理接住：
`api-mock/bridge.js` 把 `https://x/y` 改写成 `http://127.0.0.1:8898/proxy?url=<整条原始 URL>`，
这里用 Python 的 urllib（带 TLS、带 cookie jar）真发出去，再把响应体原样回给应用。

cookie 为什么在这里维护：`jsapi.http` 不回响应头，应用侧拿不到 `set-cookie`，登录态存不下来。
代理自己持有 cookie jar 就能把短信登录/二维码登录的会话串起来，够调试用。

用法（`devctl sim start --mock` 会自动拉起，不用手动跑）：
    python scripts/sim_fetch_proxy.py              # 默认 8898
    python scripts/sim_fetch_proxy.py --port 8897

接口：
    GET/POST /proxy?url=<urlencoded>   代发该 URL，返回响应体（HTTP 状态尽量透传）
    GET      /stats                    计数与最近若干条流水
    GET      /                         说明页
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

TIMEOUT = 20
# 逐跳头不该转发（RFC 7230 §6.1）；Host 由 urllib 按目标重算
_HOP = {
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "accept-encoding",
}

# 所有代发请求共用一个 cookie jar：模拟器里只有一个「用户」
_jar = http.cookiejar.CookieJar()
_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(_jar))

_log: list[dict] = []
_log_lock = threading.Lock()
_LOG_MAX = 40
_ok = 0
_err = 0


def _note(entry: dict) -> None:
    with _log_lock:
        _log.append(entry)
        if len(_log) > _LOG_MAX:
            del _log[0]


def _forward(url: str, method: str, headers: dict, body: bytes,
             ctype_override: str | None = None) -> tuple[int, bytes, str]:
    hdrs = {k: v for k, v in headers.items() if k.lower() not in _HOP}
    hdrs.setdefault("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) BetterPenNcm-sim")
    if ctype_override:
        hdrs["Content-Type"] = ctype_override
    req = urllib.request.Request(url, data=body if method not in ("GET", "HEAD") else None,
                                 headers=hdrs, method=method)
    try:
        with _opener.open(req, timeout=TIMEOUT) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "application/octet-stream")
    except urllib.error.HTTPError as e:  # 4xx/5xx 也是有效响应，正文要还给应用
        try:
            data = e.read()
        except Exception:  # noqa: BLE001 - 读失败就当空体
            data = b""
        return e.code, data, (e.headers.get("Content-Type") if e.headers else None) or "text/plain"
    except Exception as e:  # noqa: BLE001 - 网络/TLS 失败统一变成 502 文本
        return 502, ("sim_fetch_proxy: %s" % e).encode("utf-8"), "text/plain; charset=utf-8"


PAGE = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>模拟器 HTTPS 代理</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#16181d;color:#e8e8ee;
padding:8vh 10vw}h1{font-size:20px}code{background:#1e2129;padding:2px 6px;border-radius:4px}
p{color:#8b8b96;font-size:13px;line-height:1.7}</style></head><body>
<h1>模拟器 HTTPS 代理</h1>
<p>appx 的 <code>jsapi.http</code> 没有 TLS，https 请求由这里代发。</p>
<p>应用侧不用管：<code>api-mock/bridge.js</code> 自动把 <code>https://…</code> 改写成
<code>http://127.0.0.1:8898/proxy?url=…</code>。</p>
<p>流水：<a href="/stats" style="color:#d93a49">/stats</a></p>
</body></html>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: D401 - 覆盖基类
        pass

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle(self) -> None:
        global _ok, _err
        u = urlsplit(self.path)
        if u.path == "/":
            self._send(200, PAGE.encode("utf-8"), "text/html; charset=utf-8")
            return
        if u.path == "/stats":
            with _log_lock:
                body = json.dumps({"ok": _ok, "err": _err, "cookies": len(_jar),
                                   "log": list(_log)}, ensure_ascii=False)
            self._send(200, body.encode("utf-8"), "application/json; charset=utf-8")
            return
        if u.path != "/proxy":
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return

        target = (parse_qs(u.query).get("url") or [""])[0]
        if not target:
            self._send(400, b"missing url", "text/plain; charset=utf-8")
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        body = self.rfile.read(n) if n > 0 else b""
        # appx 只发对象体：字符串被 api-mock 包成 {"__simBody": "...", "__ct": "..."}
        ctype_override = None
        if body[:1] == b"{":
            try:
                obj = json.loads(body.decode("utf-8"))
                if isinstance(obj, dict) and "__simBody" in obj:
                    body = str(obj.get("__simBody") or "").encode("utf-8")
                    ctype_override = obj.get("__ct") or None
            except Exception:  # noqa: BLE001 - 不是包装体就按原样转发
                pass
        started = time.time()
        status, data, ctype = _forward(target, self.command, dict(self.headers), body,
                                       ctype_override)
        if status < 400:
            _ok += 1
        else:
            _err += 1
        _note({
            "t": round(time.time(), 2),
            "method": self.command,
            "url": target[:140],
            "status": status,
            "bytes": len(data),
            "ms": int((time.time() - started) * 1000),
        })
        self._send(status, data, ctype)

    def do_GET(self):
        self._handle()

    def do_POST(self):
        self._handle()

    def do_PUT(self):
        self._handle()


def main() -> int:
    ap = argparse.ArgumentParser(description="模拟器 HTTPS 代发代理")
    ap.add_argument("--port", type=int, default=8898)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"HTTPS 代理已启动： http://{args.host}:{args.port}/")
    print(f"  代发流水： http://{args.host}:{args.port}/stats")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
