#!/usr/bin/env python3
"""模拟器的文本输入服务：让 PC 键盘能把文字送进正在跑的 appx。

为什么需要它：appx 没有 `global` 裸模块（只注册 pm / nvue / $service / $service_proxy / $am
五个 QJS loader），系统输入法在 PC 上拉不起来。`api-mock/global.js` 把 startTextEdit 接到
本服务：应用点开文本框 → 这里记下「有人在等输入」并挂住请求 → 你在浏览器页面里打字回车 →
文本就从这个挂住的请求回到应用。

为什么是长轮询（`/wait`）而不是 `/next` 轮询：appx 里 `api-mock` 的 Promise 链会在第一次
请求后就断掉（`/waiting` 到达了服务端，后续 `setTimeout` 重排的 `/next` 一次都没发出，
见 commit 记录的实测），所以应用侧**不用 Promise**、只靠「一个请求 + 它的回调」完成投递。

用法：
    python scripts/sim_input_server.py            # 默认 8899
    python scripts/sim_input_server.py --port 9000

然后打开 http://127.0.0.1:8899/ ，应用里点搜索框/登录框时页面会亮起来，输入回车即可。
不开浏览器也能投递（PowerShell）：
    curl.exe -s -X POST --data-binary "周杰伦" http://127.0.0.1:8899/text

接口：
    GET  /             输入页面（自动轮询 /state）
    GET  /state        {waiting, hint, pending, alive_ms, waits}
                       waiting = 应用此刻正挂着长轮询的数量 > 0（不是心跳老化，放弃后立刻归零）
    GET  /wait?hint=&timeout=
                       应用侧长轮询：登记「正在等输入」并挂住，等到文本就返回文本，
                       到期返回空串（应用立刻再发一个）。waiting 由 last_seen 做 15s 心跳老化
    POST /text         投递文本（请求体就是文本，UTF-8）
    GET  /done         应用侧放弃等待，清掉 waiting
    GET  /log?msg=     应用侧留下的追踪（console 在 appx 里看不到，只能这么捞）
    GET  /stats        自检用：各路径计数 + 最近追踪 + 当前状态
    GET  /waiting      /next  旧轮询接口，保留兼容
    OPTIONS *          预检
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

# 应用侧登记的状态与待投递文本；单实例、单用户，不需要锁以外的东西
_state = {"hint": "", "pending": "", "last_seen": 0.0}
# 真正挂着长轮询的请求数：页面据此判断「应用此刻正在等输入」。
# 比按 last_seen 做心跳老化准——应用放弃后 waiting 立刻归零，不会留一段骗人的「正在等输入」。
_active_waits = 0
_cond = threading.Condition()

# 自检面板：appx 的 console 全被 DEVNULL 丢掉，界面不出问题时这里就是唯一现场
_stats = {"started": time.time(), "paths": {}, "trace": []}
_TRACE_MAX = 40

PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>模拟器输入</title>
<style>
  body { font-family: system-ui, "Microsoft YaHei", sans-serif; background:#16181d; color:#e8e8ee;
         display:flex; flex-direction:column; align-items:center; padding-top:12vh; }
  h1 { font-size: 20px; font-weight: 600; margin-bottom: 6px; }
  #hint { color:#8b8b96; font-size: 13px; height: 18px; margin-bottom: 18px; }
  #box { width: min(520px, 84vw); font-size: 20px; padding: 12px 14px; border-radius: 10px;
         border: 1px solid #3a3d46; background:#1e2129; color:#fff; outline: none; }
  #box.active { border-color:#d93a49; box-shadow: 0 0 0 3px rgba(217,58,73,.18); }
  #tip { margin-top: 14px; font-size: 12px; color:#6f6f7a; }
  #diag { margin-top: 26px; font-size: 11px; color:#4d4d57; font-family: ui-monospace, monospace; }
</style></head>
<body>
  <h1>模拟器文本输入</h1>
  <div id="hint">应用还没点开输入框</div>
  <input id="box" autocomplete="off" placeholder="在这里打字，回车发送">
  <div id="tip">回车发送 · Esc 取消（回空值）</div>
  <div id="diag">—</div>
<script>
const box = document.getElementById('box');
const hint = document.getElementById('hint');
const diag = document.getElementById('diag');
let waiting = false;

function fmt(ms) {
  if (ms < 0) return '从没联络过';
  if (ms < 1200) return Math.round(ms) + 'ms 前';
  return Math.round(ms / 1000) + 's 前';
}

async function poll() {
  try {
    const r = await fetch('/state');
    const s = await r.json();
    const was = waiting;
    waiting = s.waiting;
    box.classList.toggle('active', waiting);
    hint.textContent = waiting
      ? ('应用正在等输入' + (s.hint ? '：' + s.hint : ''))
      : '应用还没点开输入框';
    diag.textContent = '应用最后联络 ' + fmt(s.alive_ms)
      + (s.pending ? ' · 有未取走的文本' : '');
    if (waiting && !was) box.focus();
  } catch (e) {}
  setTimeout(poll, 400);
}
poll();

async function send(text) {
  await fetch('/text', { method: 'POST', body: text });
  box.value = '';
}

box.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { e.preventDefault(); send(box.value); }
  else if (e.key === 'Escape') { e.preventDefault(); send(''); }
});
</script>
</body></html>
"""


def _trace(msg: str) -> int:
    with _cond:
        _stats["trace"].append({"t": round(time.time() - _stats["started"], 2), "msg": msg})
        if len(_stats["trace"]) > _TRACE_MAX:
            del _stats["trace"][0]
    return 0


def _body_text(raw: bytes) -> str:
    """请求体 → 文本。appx 的 jsapi.http 只发对象体，字符串会被 api-mock 包成
    {"__simBody": "...", "__ct": "..."}（实测：传字符串时 Content-Length 恒为 0）。
    正常是 JSON；万一被编成 form（`__ct=..&__simBody=..`）也认。"""
    if raw[:1] in (b"{", b"_"):
        try:
            obj = json.loads(raw.decode("utf-8"))
            if isinstance(obj, dict) and "__simBody" in obj:
                return str(obj.get("__simBody") or "")
        except (ValueError, UnicodeDecodeError):
            text = raw.decode("utf-8", errors="replace")
            got = parse_qs(text).get("__simBody")
            if got:
                return got[0]
    return raw.decode("utf-8", errors="replace")


class Handler(BaseHTTPRequestHandler):
    # 日志只留错误：/state 每 400ms 一次，打全量会刷屏
    def log_message(self, fmt, *args):  # noqa: D401 - 覆盖基类
        pass

    def _send(self, code: int, body: bytes, ctype: str = "text/plain; charset=utf-8") -> None:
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

    def _count(self, path: str) -> None:
        with _cond:
            p = _stats["paths"]
            p[path] = p.get(path, 0) + 1

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.end_headers()

    def do_GET(self):
        global _active_waits
        u = urlparse(self.path)
        self._count(u.path)

        if u.path == "/":
            self._send(200, PAGE.encode("utf-8"), "text/html; charset=utf-8")
            return

        if u.path == "/state":
            now = time.time()
            with _cond:
                age = (now - _state["last_seen"]) * 1000 if _state["last_seen"] else -1
                alive = _active_waits > 0
                payload = json.dumps(
                    {
                        "waiting": alive,
                        "hint": _state["hint"] if alive else "",
                        "pending": bool(_state["pending"]),
                        "alive_ms": int(age),
                        "waits": _active_waits,
                    },
                    ensure_ascii=False,
                )
            self._send(200, payload.encode("utf-8"), "application/json; charset=utf-8")
            return

        if u.path == "/wait":
            qs = parse_qs(u.query)
            hint = (qs.get("hint") or [""])[0]
            try:
                hold = float((qs.get("timeout") or ["8"])[0])
            except ValueError:
                hold = 8.0
            hold = max(1.0, min(30.0, hold))
            deadline = time.time() + hold
            text = ""
            with _cond:
                _active_waits += 1
                _state["hint"] = hint
                _state["last_seen"] = time.time()
            try:
                with _cond:
                    while True:
                        if _state["pending"]:
                            text = _state["pending"]
                            _state["pending"] = ""
                            _state["hint"] = ""
                            break
                        remain = deadline - time.time()
                        if remain <= 0:
                            break
                        _cond.wait(remain)
                    _state["last_seen"] = time.time()
            finally:
                with _cond:
                    _active_waits -= 1
                    _cond.notify_all()
            self._send(200, text.encode("utf-8"))
            return

        if u.path == "/next":
            with _cond:
                text = _state["pending"]
                _state["pending"] = ""
                if text:
                    _state["hint"] = ""
            self._send(200, text.encode("utf-8"))
            return

        if u.path == "/waiting":
            # 旧接口：只记 hint，不再影响 waiting（waiting 由「挂着几个长轮询」决定）
            hint = (parse_qs(u.query).get("hint") or [""])[0]
            with _cond:
                _state["hint"] = hint
                _state["last_seen"] = time.time()
            self._send(200, b"ok")
            return

        if u.path == "/done":
            with _cond:
                _state["hint"] = ""
                _cond.notify_all()
            self._send(200, b"ok")
            return

        if u.path == "/log":
            msg = (parse_qs(u.query).get("msg") or [""])[0]
            _trace(msg)
            self._send(200, b"ok")
            return

        if u.path == "/echo":
            # 探针端点：appx 的 jsapi.http POST 到底有没有把 body 发出来（读 /stats 的 trace）
            tag = (parse_qs(u.query).get("tag") or [""])[0]
            _trace("echo GET tag=%s" % tag)
            self._send(200, b"ok")
            return

        if u.path == "/stats":
            now = time.time()
            with _cond:
                body = json.dumps(
                    {
                        "uptime_s": round(now - _stats["started"], 1),
                        "paths": dict(_stats["paths"]),
                        "trace": list(_stats["trace"]),
                        "state": {
                            "waiting": _active_waits > 0,
                            "waits": _active_waits,
                            "hint": _state["hint"],
                            "pending": _state["pending"],
                            "seen_ms_ago": int((now - _state["last_seen"]) * 1000)
                            if _state["last_seen"]
                            else -1,
                        },
                    },
                    ensure_ascii=False,
                )
            self._send(200, body.encode("utf-8"), "application/json; charset=utf-8")
            return

        self._send(404, b"not found")

    def do_POST(self):
        u = urlparse(self.path)
        self._count(u.path)
        if u.path == "/echo":
            tag = (parse_qs(u.query).get("tag") or [""])[0]
            try:
                n = int(self.headers.get("Content-Length") or -1)
            except ValueError:
                n = -1
            raw = self.rfile.read(n) if n > 0 else b""
            _trace("echo POST tag=%s cl=%d recv=%d body=%r"
                   % (tag, n, len(raw), raw[:40]))
            self._send(200, b"ok")
            return
        if u.path != "/text":
            self._send(404, b"not found")
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b""
        text = _body_text(raw)
        with _cond:
            _state["pending"] = text
            _cond.notify_all()
        _trace("POST /text len=%d" % len(text))
        self._send(200, b"ok")


def main() -> int:
    ap = argparse.ArgumentParser(description="模拟器文本输入服务")
    ap.add_argument("--port", type=int, default=8899)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"输入服务已启动： http://{args.host}:{args.port}/")
    print("  应用里点开搜索框/登录框后，在这个页面打字回车即可")
    print("  不开浏览器也能投递： curl.exe -s -X POST --data-binary \"周杰伦\" "
          f"http://{args.host}:{args.port}/text")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
