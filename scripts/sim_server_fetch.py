"""HTTPS 代发：appx 的 libcurl 没编进 TLS，https 请求全部由 PC 侧代发。

实测（mock 的 Fetch 把每条请求都回报到 `/input/log`）：

    [fetch] → GET https://music.163.com/api/search/get/web?s=miku...
    [fetch] ← 失败 curl curl_easy_perform failed, errorCode: 1     # CURLE_UNSUPPORTED_PROTOCOL

所以 `api-mock/bridge.js` 把 `https://x/y` 改写成
`http://127.0.0.1:8899/fetch/proxy?url=<整条原始 URL>`，这里用 urllib（带 TLS）真发出去，
响应体原样回给应用，HTTP 状态尽量透传（4xx/5xx 的正文也要还给应用）。

cookie 为什么在这里维护：`jsapi.http` 不回响应头，应用侧拿不到 `set-cookie`，登录态存不下来。
代理自己持有 cookie jar 就能把短信登录/二维码登录的会话串起来，够调试用。

接口：
    ANY  /fetch/proxy?url=<urlencoded>   代发该 URL，返回响应体
"""

from __future__ import annotations

import http.cookiejar
import json
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs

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

# 所有代发请求共用一个 cookie jar：模拟器里只有一个「用户」。
# jsapi.http 不暴露响应头，应用侧拿不到 set-cookie，登录会话只能靠这里串起来。
_jar = http.cookiejar.CookieJar()
_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(_jar))

_log: list[dict] = []
_lock = threading.Lock()
_LOG_MAX = 60
_ok = 0
_err = 0


def snapshot() -> dict:
    with _lock:
        return {"ok": _ok, "err": _err, "cookies": len(_jar), "log": list(_log)}


def _forward(url: str, method: str, headers: dict, body: bytes,
             ctype_override: str | None = None) -> tuple[int, bytes, str]:
    hdrs = {k: v for k, v in headers.items() if k.lower() not in _HOP}
    hdrs.setdefault("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) BetterPenNcm-sim")
    if ctype_override:
        hdrs["Content-Type"] = ctype_override
    req = urllib.request.Request(
        url,
        data=body if method not in ("GET", "HEAD") else None,
        headers=hdrs,
        method=method,
    )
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
        return 502, ("sim_server fetch: %s" % e).encode("utf-8"), "text/plain; charset=utf-8"


def handle(handler: BaseHTTPRequestHandler, u, raw: bytes, unwrap) -> bool:
    """代发 GET/POST/PUT；命中返回 True（响应已发出）。"""
    global _ok, _err
    if not u.path.startswith("/fetch/"):
        return False
    if u.path != "/fetch/proxy":
        handler.send_text(404, "not found")
        return True

    target = (parse_qs(u.query).get("url") or [""])[0]
    if not target:
        handler.send_text(400, "missing url")
        return True

    body = unwrap(raw)
    # __ct 里带着应用原本想用的 Content-Type（api-mock 为了让 body 真发出去换成了 JSON）
    ctype_override = None
    if raw[:1] == b"{":
        try:
            obj = json.loads(raw.decode("utf-8"))
            if isinstance(obj, dict) and "__simBody" in obj:
                ctype_override = obj.get("__ct") or None
        except ValueError:
            pass

    started = time.time()
    status, data, ctype = _forward(target, handler.command, dict(handler.headers), body,
                                   ctype_override)
    if status < 400:
        _ok += 1
    else:
        _err += 1
    with _lock:
        _log.append({
            "t": round(time.time(), 2),
            "method": handler.command,
            "url": target[:140],
            "status": status,
            "bytes": len(data),
            "ms": int((time.time() - started) * 1000),
        })
        if len(_log) > _LOG_MAX:
            del _log[0]
    handler.send_bytes(status, data, ctype)
    return True
