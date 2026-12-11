# 接收词典笔小程序 POST 过来的日志，落到 device_log.txt
# 用法: python scripts/logserver.py
#
# 模拟器（devctl sim start --mock）里 appx 的 jsapi.http 只发对象体，字符串体恒为空，
# 所以 api-mock/bridge.js 会把日志包成 {"__simBody": "...", "__ct": "..."}（或被编成
# form `__ct=..&__simBody=..`）。这里两种都拆，落到文件里的仍是干净的一行。
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'device_log.txt')


def unwrap(data: bytes) -> bytes:
    text = data.decode('utf-8', 'replace')
    if text[:1] in ('{', '_'):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict) and '__simBody' in obj:
                return str(obj.get('__simBody') or '').encode('utf-8')
        except ValueError:
            got = parse_qs(text).get('__simBody')
            if got:
                return got[0].encode('utf-8')
    return data


class H(BaseHTTPRequestHandler):
    def _log(self):
        n = int(self.headers.get('Content-Length', 0))
        data = unwrap(self.rfile.read(n)) if n > 0 else b''
        with open(OUT, 'ab') as f:
            f.write(data)
            f.write(b'\n')
        print('received %d bytes -> %s' % (len(data), os.path.abspath(OUT)), flush=True)
        self.send_response(200)
        self.send_header('Content-Length', '2')
        self.end_headers()
        self.wfile.write(b'ok')

    def do_POST(self):
        self._log()

    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Length', '5')
        self.end_headers()
        self.wfile.write(b'alive')

    def log_message(self, *a):
        pass

if __name__ == '__main__':
    print('log server on 0.0.0.0:8888, writing to', os.path.abspath(OUT), flush=True)
    HTTPServer(('0.0.0.0', 8888), H).serve_forever()
