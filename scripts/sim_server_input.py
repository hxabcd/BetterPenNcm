"""输入通道：让 PC 键盘把文字送进正在跑的 appx。

appx 只注册 pm / nvue / $service / $service_proxy / $am 五个 QJS loader，没有 `global`
裸模块，系统输入法在 PC 上拉不起来。`api-mock/global.js` 把 startTextEdit 接到这里：
应用点开文本框 → 登记「有人在等输入」并挂住请求 → 浏览器页面里打字回车 → 文本就从这个
挂住的请求回到应用。服务不在就**直接取消**（不伪造任何值——假数据比没有更难查）。

为什么是长轮询而不是短轮询：实测在 appx 里 api-mock 的 Promise 链只推进第一段
（登记到达了服务端，之后 `setTimeout` 重排的轮询一次都没发出，用户打的字一直挂在服务端
没人取）。所以应用侧不用 Promise，只靠「一个请求 + 它的回调」完成投递。

接口：
    GET  /input/state          {waiting, hint, pending, alive_ms, waits}
                               waiting = 应用此刻正挂着长轮询（放弃后立刻归零，不做心跳老化）
    GET  /input/wait?hint=&timeout=
                               应用侧长轮询：登记并挂住，等到文本就返回，到期返回空串
    POST /input/text           投递文本（请求体就是文本，UTF-8）
    GET  /input/done           应用侧放弃等待
    GET  /input/log?msg=       应用侧追踪（console 在 appx 里看不到，只能这么捞）
    GET  /                     输入页面（自动轮询 /input/state）
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs

_state = {"hint": "", "pending": "", "last_seen": 0.0}
# 真正挂着长轮询的请求数：页面据此判断「应用此刻正在等输入」。
# 比按 last_seen 做心跳老化准——应用放弃后立刻归零，不会留一段骗人的「正在等输入」。
_active_waits = 0
_cond = threading.Condition()

_trace: list[dict] = []
_TRACE_MAX = 120
_started = time.time()


def note(msg: str) -> None:
    with _cond:
        _trace.append({"t": round(time.time() - _started, 2), "msg": msg})
        if len(_trace) > _TRACE_MAX:
            del _trace[0]


def snapshot() -> dict:
    now = time.time()
    with _cond:
        return {
            "state": {
                "waiting": _active_waits > 0,
                "waits": _active_waits,
                "hint": _state["hint"],
                "pending": _state["pending"],
                "seen_ms_ago": int((now - _state["last_seen"]) * 1000)
                if _state["last_seen"]
                else -1,
            },
            "trace": list(_trace),
        }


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
    const r = await fetch('/input/state');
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
  await fetch('/input/text', { method: 'POST', body: text });
  box.value = '';
}

box.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { e.preventDefault(); send(box.value); }
  else if (e.key === 'Escape') { e.preventDefault(); send(''); }
});
</script>
</body></html>
"""


def _handle_get(handler: BaseHTTPRequestHandler, u) -> bool:
    """输入通道的 GET；命中返回 True（响应已发出）。"""
    global _active_waits
    path = u.path

    if path == "/":
        handler.send_text(200, PAGE, "text/html; charset=utf-8")
        return True

    if path == "/input/state":
        snap = snapshot()["state"]
        handler.send_json(200, {
            "waiting": snap["waiting"],
            "hint": snap["hint"] if snap["waiting"] else "",
            "pending": bool(snap["pending"]),
            "alive_ms": snap["seen_ms_ago"],
            "waits": snap["waits"],
        })
        return True

    if path == "/input/wait":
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
        handler.send_text(200, text)
        return True

    if path == "/input/done":
        with _cond:
            _state["hint"] = ""
            _cond.notify_all()
        handler.send_text(200, "ok")
        return True

    if path == "/input/log":
        note((parse_qs(u.query).get("msg") or [""])[0])
        handler.send_text(200, "ok")
        return True

    return False


def _handle_post(handler: BaseHTTPRequestHandler, u, raw: bytes, unwrap) -> bool:
    if u.path != "/input/text":
        return False
    text = unwrap(raw).decode("utf-8", errors="replace")
    with _cond:
        _state["pending"] = text
        _cond.notify_all()
    note("POST /input/text len=%d" % len(text))
    handler.send_text(200, "ok")
    return True


def handle(handler: BaseHTTPRequestHandler, u, raw: bytes, unwrap) -> bool:
    """统一入口（与其它两块同签名）：GET 走查询，POST 只有投递文本。"""
    if handler.command in ("GET", "HEAD"):
        return _handle_get(handler, u)
    return _handle_post(handler, u, raw, unwrap)
