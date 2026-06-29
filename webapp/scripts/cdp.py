#!/usr/bin/env python3
"""最小 CDP (Chrome DevTools Protocol) websocket 客户端，用标准库手写。
用法: python3 cdp.py <port> <ws_path> <js_expression>
"""
import socket, base64, os, json, struct, time, sys

PORT = int(sys.argv[1])
PATH = sys.argv[2]
EXPR = sys.argv[3] if len(sys.argv) > 3 else "1+1"

s = socket.create_connection(('127.0.0.1', PORT))
key = base64.b64encode(os.urandom(16)).decode()
req = (f"GET {PATH} HTTP/1.1\r\nHost: localhost:{PORT}\r\nUpgrade: websocket\r\n"
       f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
       "Sec-WebSocket-Version: 13\r\n\r\n")
s.sendall(req.encode())
buf = b''
while b'\r\n\r\n' not in buf:
    buf += s.recv(4096)


def send_frame(data_str):
    data = data_str.encode()
    mask = os.urandom(4)
    ln = len(data)
    header = bytearray([0x81])  # FIN + text
    if ln < 126:
        header.append(0x80 | ln)
    elif ln < 65536:
        header.append(0x80 | 126); header += struct.pack('>H', ln)
    else:
        header.append(0x80 | 127); header += struct.pack('>Q', ln)
    header += mask
    masked = bytes(data[i] ^ mask[i % 4] for i in range(ln))
    s.sendall(bytes(header) + masked)


def recvn(n):
    out = b''
    while len(out) < n:
        chunk = s.recv(n - len(out))
        if not chunk:
            break
        out += chunk
    return out


def recv_frame():
    hdr = recvn(2)
    if len(hdr) < 2:
        return None
    b0, b1 = hdr[0], hdr[1]
    ln = b1 & 0x7f
    if ln == 126:
        ln = struct.unpack('>H', recvn(2))[0]
    elif ln == 127:
        ln = struct.unpack('>Q', recvn(8))[0]
    if b1 & 0x80:
        mk = recvn(4)
    payload = recvn(ln) if ln else b''
    if b1 & 0x80:
        payload = bytes(payload[i] ^ mk[i % 4] for i in range(len(payload)))
    return payload.decode(errors='replace')


_next = [0]


def eval_js(expr):
    _next[0] += 1
    cid = _next[0]
    send_frame(json.dumps({"id": cid, "method": "Runtime.evaluate",
                           "params": {"expression": expr, "returnByValue": True,
                                      "awaitPromise": True}}))
    s.settimeout(15)
    while True:
        f = recv_frame()
        if f is None:
            return None
        try:
            obj = json.loads(f)
        except Exception:
            continue
        if obj.get("id") == cid:
            return obj


# enable + drain initial events
send_frame(json.dumps({"id": 999, "method": "Runtime.enable"}))
time.sleep(0.3)
s.settimeout(0.5)
try:
    while True:
        recv_frame()
except Exception:
    pass

r = eval_js(EXPR)
if r:
    res = r.get('result', {}).get('result', {})
    val = res.get('value')
    if val is not None:
        print(val)
    else:
        print(json.dumps(r.get('result', {}), ensure_ascii=False)[:1500])
else:
    print("NO_RESPONSE")
