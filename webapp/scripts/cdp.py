#!/usr/bin/env python3
"""
CDP (Chrome DevTools Protocol) 移动端布局调试工具

用途：
  在 Capacitor WebView 真机上执行任意 JavaScript，测量 DOM 坐标，
  验证移动端键盘遮挡 / 布局问题。纯 python3 标准库实现，零第三方依赖。

为什么需要这个工具：
  移动端键盘遮挡、底部按钮定位等问题，截图和 AI 视觉工具对"白底留白 +
  输入法候选词栏"的场景判断极不可靠（曾把按钮悬空 233px 的截图误判成
  "紧贴键盘"）。直接通过 CDP 读取 getBoundingClientRect / visualViewport
  坐标才是金标准。

前置条件：
  1. 装非 prod 包：prod 关闭 WebView 调试且不可调试（debuggable=false），
     其余部署代号在 capacitor.config.ts 的 android.webContentsDebuggingEnabled 开启
  2. adb 连接设备，定位 WebView devtools socket（每个 WebView 进程一个）：
       adb shell cat /proc/net/unix | grep webview_devtools_remote
     形如 @webview_devtools_remote_<pid>
  3. 转发到本地端口：
       adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>
  4. 获取目标页面的 ws path：
       curl -s http://localhost:9222/json
     从输出的 webSocketDebuggerUrl 字段取 path（/devtools/page/<id>）
     多个 socket 时，对比 Android-Package 字段确认目标 APP

用法：
  python3 scripts/cdp.py <port> <ws_path> <js_expression>

  js_expression 的返回值会被直接打印。推荐用 JSON.stringify 包裹多字段，
  一次读取多个指标。

示例：
  # 测量创建任务页"提交按钮"到键盘的间距（gap）
  python3 scripts/cdp.py 9222 /devtools/page/ABCD \\
    "(function(){var b=document.querySelector('form button[type=submit]'); \\
    var r=b.getBoundingClientRect(); \\
    return JSON.stringify({gap:Math.round(visualViewport.height-r.bottom), \\
    vvH:Math.round(visualViewport.height), btnBottom:Math.round(r.bottom)});})()"

典型指标（键盘遮挡验证）：
  - visualViewport.height：键盘弹出时会变小（=键盘以上的可见高度）
  - 底部元素 getBoundingClientRect().bottom 与 visualViewport.height 的差值
    = 元素到键盘的空白；理想 ≈ 设计留白（如 PageFooter pb-6 = 24px），
    差值过大 = 元素悬空，负值 = 元素被键盘遮挡

原理：
  手写最小 WebSocket 客户端（socket + base64 握手 + RFC 6455 frame 收发），
  通过 CDP 的 Runtime.evaluate 在页面执行 JS 并取回返回值。
"""

import argparse
import base64
import json
import os
import socket
import struct
import sys
import time


def send_frame(sock, text):
    """发送一个 masked text frame（客户端→服务端必须 mask）。"""
    data = text.encode()
    mask = os.urandom(4)
    n = len(data)
    header = bytearray([0x81])  # FIN + text opcode
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack('>H', n)
    else:
        header.append(0x80 | 127)
        header += struct.pack('>Q', n)
    header += mask
    masked = bytes(data[i] ^ mask[i % 4] for i in range(n))
    sock.sendall(bytes(header) + masked)


def _recv(sock, n):
    """确保读到 n 字节。"""
    out = b''
    while len(out) < n:
        chunk = sock.recv(n - len(out))
        if not chunk:
            break
        out += chunk
    return out


def recv_frame(sock):
    """接收一个 frame，返回解码后的字符串（仅处理 text frame）。"""
    hdr = _recv(sock, 2)
    if len(hdr) < 2:
        return None
    _b0, b1 = hdr[0], hdr[1]
    n = b1 & 0x7F
    if n == 126:
        n = struct.unpack('>H', _recv(sock, 2))[0]
    elif n == 127:
        n = struct.unpack('>Q', _recv(sock, 8))[0]
    if b1 & 0x80:
        mk = _recv(sock, 4)
    payload = _recv(sock, n) if n else b''
    if b1 & 0x80:
        payload = bytes(payload[i] ^ mk[i % 4] for i in range(len(payload)))
    return payload.decode(errors='replace')


def evaluate(sock, expr):
    """执行 JS，返回 (value_text, exception_text)。exception_text 非 None 即出错。"""
    send_frame(sock, json.dumps({'id': 1, 'method': 'Runtime.enable'}))
    time.sleep(0.3)
    # 排空 Runtime.enable 触发的事件流
    sock.settimeout(0.5)
    try:
        while True:
            recv_frame(sock)
    except socket.timeout:
        pass

    send_frame(sock, json.dumps({
        'id': 2,
        'method': 'Runtime.evaluate',
        'params': {'expression': expr, 'returnByValue': True, 'awaitPromise': True},
    }))
    sock.settimeout(15)
    while True:
        frame = recv_frame(sock)
        if frame is None:
            return None, 'NO_RESPONSE（连接断开）'
        try:
            obj = json.loads(frame)
        except json.JSONDecodeError:
            continue
        if obj.get('id') != 2:
            continue
        result = obj.get('result', {})
        if 'exceptionDetails' in result:
            return None, json.dumps(result['exceptionDetails'], ensure_ascii=False)[:1000]
        value = result.get('result', {}).get('value')
        if value is None:
            return None, json.dumps(result.get('result', {}), ensure_ascii=False)[:1000]
        return value, None


def main():
    parser = argparse.ArgumentParser(
        description='CDP 移动端布局调试工具：在 WebView 真机执行 JS 测 DOM 坐标',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog='前置条件和示例详见脚本顶部 docstring。',
    )
    parser.add_argument('port', type=int, help='adb forward 的本地端口（如 9222）')
    parser.add_argument('ws_path', help='页面 ws path（如 /devtools/page/<id>）')
    parser.add_argument('expr', help='要执行的 JS 表达式（推荐 return JSON.stringify(...)）')
    args = parser.parse_args()

    try:
        sock = socket.create_connection(('127.0.0.1', args.port), timeout=5)
    except OSError as e:
        print(f'连接 {args.port} 失败：{e}\n请确认已 adb forward 且端口正确', file=sys.stderr)
        sys.exit(1)

    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f'GET {args.ws_path} HTTP/1.1\r\n'
        f'Host: localhost:{args.port}\r\n'
        'Upgrade: websocket\r\n'
        'Connection: Upgrade\r\n'
        f'Sec-WebSocket-Key: {key}\r\n'
        'Sec-WebSocket-Version: 13\r\n\r\n'
    )
    sock.sendall(req.encode())
    buf = b''
    while b'\r\n\r\n' not in buf:
        buf += sock.recv(4096)
    if b'101' not in buf.split(b'\r\n')[0]:
        print('WebSocket 握手失败：', buf.split(b'\r\n')[0].decode(errors='replace'), file=sys.stderr)
        sys.exit(1)

    try:
        value, err = evaluate(sock, args.expr)
    finally:
        sock.close()

    if err:
        print('JS 执行错误：', err, file=sys.stderr)
        sys.exit(1)
    print(value)


if __name__ == '__main__':
    main()
