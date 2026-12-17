#!/usr/bin/env python3
"""winops 真实桌面验收 runner（Windows / beecodeai-desktop）。

在 win11-test 的 session 1、桌面 unlocked 时经计划任务 /IT 运行：
  python acceptance.py --phase t4 --out <dir> --app-exe "%LOCALAPPDATA%\\BeeCodeAI-t4gui\\beecodeai-desktop.exe" \
      --server-url http://127.0.0.1:<port> --account ... --password ... --config-code ...
  python acceptance.py --phase t5 --out <dir> --app-exe ... --server-url ...
  python acceptance.py --phase dump --out <dir>

按 expectations.json 聚合 required/optional：任一 required 非 pass → run.json.result=fail 且 exit 1。
主路径 UIA raw.invoke()/set_text()；坐标点击仅兜底且前后截图。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

sys.stdout.reconfigure(encoding="utf-8")

from winops import Desktop, Keyboard, Mouse, hold_awake, is_locked  # noqa: E402

DOWNLOAD_FIXTURE = b"T5_DOWNLOAD_FIXTURE_V1"
LOGIN_BTN = "登录艺爪编程"


class Fail(Exception):
    pass


class Skip(Exception):
    pass


def validate_image(img, min_variance=1.0):
    """屏幕区域截图可能因窗口最小化/被遮挡而为空或近纯色；保存前机器校验。"""
    size = list(img.size)
    if size[0] == 0 or size[1] == 0:
        return {"ok": False, "size": size, "variance": None, "reason": "zero-size"}
    px = list(img.convert("L").getdata())
    n = min(len(px), 50000)
    sample = px[:n]
    mean = sum(sample) / max(n, 1)
    variance = sum((v - mean) ** 2 for v in sample) / max(n, 1)
    return {"ok": variance >= min_variance, "size": size, "variance": round(variance, 2)}


def pid_alive(pid):
    if not pid:
        return False
    try:
        out = subprocess.run(["tasklist", "/FI", "PID eq %s" % pid, "/FO", "CSV", "/NH"],
                             capture_output=True, timeout=15).stdout.decode("utf-8", "replace")
        return str(pid) in out
    except Exception:
        return None


def run_entry_exists(name):
    try:
        p = subprocess.run(["reg", "query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", name],
                           capture_output=True, timeout=15)
        return p.returncode == 0
    except Exception:
        return None


def windows_by_pid(pid):
    try:
        import win32gui
        import win32process
    except Exception:
        return []
    res = []

    def cb(hwnd, _):
        try:
            _, p = win32process.GetWindowThreadProcessId(hwnd)
            if p == pid:
                res.append({"hwnd": hwnd, "title": win32gui.GetWindowText(hwnd),
                            "cls": win32gui.GetClassName(hwnd), "visible": bool(win32gui.IsWindowVisible(hwnd))})
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return res


def host_of(url):
    try:
        return urlparse(url or "").hostname or ""
    except Exception:
        return ""


# 国内站 authUrl host（2026-10-18 win11-test session 1 实测：Edge 地址栏 + Edge History）：
# https://www.codebuddy.cn/login/?platform=CLI&state=<uuid>&version=<cli>
# state 每次 authStart 都是新 UUID，所以「点击前后地址栏 URL 变化」是可靠的因果信号。
EDGE_CLASS = "Chrome_WidgetWin_1"
EDGE_AUTH_HOST = "www.codebuddy.cn"
# 站点族容错：CLI version 会变、国内站子域可能迁移；仍限定在 CodeBuddy 域。
EDGE_AUTH_HOST_SUFFIX = ".codebuddy.cn"
EDGE_ADDRESS_BAR_NAMES = ("地址和搜索栏", "Address and search bar")


def msedge_pids():
    """当前 msedge.exe 的 PID 集合；把 Edge 顶层窗口限定到浏览器进程。"""
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq msedge.exe", "/FO", "CSV", "/NH"],
            capture_output=True, timeout=15,
        ).stdout.decode("utf-8", "replace")
    except Exception:
        return set()
    pids = set()
    for line in out.splitlines():
        parts = [p.strip('"') for p in line.split('","')]
        if len(parts) >= 2 and parts[0].lower() == "msedge.exe":
            try:
                pids.add(int(parts[1]))
            except ValueError:
                pass
    return pids


def process_creation_epoch(pid):
    """进程创建时间（epoch 秒）；读不到返回 None。只用于进程佐证。"""
    try:
        import win32api
        import win32con
        import win32process
    except Exception:
        return None
    try:
        handle = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        try:
            return win32process.GetProcessTimes(handle)["CreationTime"].timestamp()
        finally:
            win32api.CloseHandle(handle)
    except Exception:
        return None


def edge_process_creation():
    return {pid: process_creation_epoch(pid) for pid in msedge_pids()}


def edge_windows():
    """所有可见的 Edge 顶层窗口（msedge 进程 + Chrome_WidgetWin_1）。"""
    pids = msedge_pids()
    result = []
    for w in Desktop().windows():
        try:
            if w.raw.class_name() != EDGE_CLASS:
                continue
            if w.raw.process_id() not in pids or not w.raw.is_visible():
                continue
            result.append(w)
        except Exception:
            continue
    return result


def read_edge_address_bar(window):
    """读 Edge 地址栏(active tab) URL。

    实测 Edge 155.0.4283.45：地址栏是 Edit，name="地址和搜索栏"、auto_id="view_1017"，
    ValuePattern.CurrentValue=URL；页面 Document 不在 UIA 树里，没有 Document fallback。
    primary 按 name 命中；fallback 取任意 http(s) 值的 Edit。
    """
    fallback = []
    for node in window.raw.descendants():
        try:
            if node.element_info.control_type != "Edit":
                continue
            value = node.iface_value.CurrentValue
        except Exception:
            continue
        if value is None:
            continue
        value = str(value).strip()
        if value and node.element_info.name in EDGE_ADDRESS_BAR_NAMES:
            return value
        if value.startswith(("http://", "https://")):
            fallback.append(value)
    return fallback[0] if fallback else None


def edge_urls():
    """{window_handle: url}，只含能读出 URL 的可见 Edge 窗口。"""
    urls = {}
    for w in edge_windows():
        url = read_edge_address_bar(w)
        if url:
            urls[w.handle] = url
    return urls


def is_auth_url(url):
    parsed = urlparse(url)
    host = parsed.hostname or ""
    return (host == EDGE_AUTH_HOST or host.endswith(EDGE_AUTH_HOST_SUFFIX)) and parsed.path.startswith("/login")


# --pdf-mode 决定 t5-export-pdf（harness 落盘）与 t5-export-dialog（entry 入口证据）哪个是 required。
# T5 link 页面：正向命中任一文本视为「真实可渲染」。
RENDER_MARKERS = ("艺爪编程", "登录艺爪编程", "任务", "我的")
# 明确错误页形态；不用裸 '"code"'（真实页面含代码块会误伤）。
ERROR_MARKERS = ("MethodNotFound", "Method not found", "无法访问", "ERR_", "This site can")
PRINT_WINDOW_TITLE = "打印导出"
PDF_TARGET_NAME = "t5-export.pdf"


def looks_like_error_page(text):
    t = (text or "").strip()
    if any(k in t for k in ERROR_MARKERS):
        return True
    return t.startswith("{") and '"code"' in t and '"message"' in t


def read_page_text(win):
    """读窗口渲染页面的文本。

    不能用 Window.find(control_type="Document")：WebView 外层 Document 的 value 是
    源 URL，真正的页面文本在渲染 Document 的 TextPattern 里（见 44180 实测）。遍历所有
    Document 节点，取最长的一段（页面正文通常比 URL 长）。
    """
    texts = []
    try:
        nodes = win.raw.descendants()
    except Exception:
        return ""
    for node in nodes:
        try:
            if node.element_info.control_type != "Document":
                continue
        except Exception:
            continue
        try:
            value = node.iface_text.DocumentRange.GetText(-1)
            if value and value.strip():
                texts.append(value.strip())
        except Exception:
            pass
        try:
            value = node.iface_value.CurrentValue
            if value and str(value).strip():
                texts.append(str(value).strip())
        except Exception:
            pass
    if not texts:
        return ""
    texts.sort(key=len, reverse=True)
    return texts[0]


def find_owned_window(pid, title, timeout=15, found_attempts=6):
    """按进程 + 精确标题找窗口；不匹配继续找，避免拍到 Edge/别的部署。"""
    deadline = time.time() + timeout
    while True:
        for i in range(found_attempts):
            try:
                w = Desktop().find_window(title=title, found_index=i, timeout=1)
            except Exception:
                break
            try:
                if w.raw.process_id() == pid:
                    return w
            except Exception:
                continue
        if time.time() >= deadline:
            raise Fail("no window title=%r owned by pid=%s within %ss" % (title, pid, timeout))
        time.sleep(0.5)


def wait_file_stable(path, timeout=120, interval=0.5):
    """等文件出现且大小连续两次一致；返回稳定大小，超时 None。"""
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            if path.is_file():
                size = path.stat().st_size
                if size > 0 and size == last:
                    return size
                last = size
        except Exception:
            pass
        time.sleep(interval)
    return None


def pdf_page_info(data):
    """返回 (page_count, media_box)；优先 raw scan，扫不到退 pypdf。"""
    text = data.decode("latin-1", "replace")
    pages = len(re.findall(r"/Type\s*/Page[^s]", text))
    box = None
    m = re.search(r"/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]", text)
    if m:
        box = [float(x) for x in m.groups()]
    if pages == 0 or box is None:
        try:
            import io

            from pypdf import PdfReader

            reader = PdfReader(io.BytesIO(data))
            pages = pages or len(reader.pages)
            if box is None and reader.pages:
                b = reader.pages[0].mediabox
                box = [float(b.left), float(b.bottom), float(b.right), float(b.top)]
        except Exception:
            pass
    return pages, box


def assert_pdf_file(path):
    data = path.read_bytes()
    detail = {"file": str(path), "size": len(data)}
    if not data.startswith(b"%PDF-"):
        raise Fail("not a PDF (missing %%PDF- header): %s" % detail)
    pages, box = pdf_page_info(data)
    detail["pages"] = pages
    detail["mediaBox"] = box
    if pages < 1:
        raise Fail("PDF has no page object: %s" % detail)
    if box is None:
        # 读不到 MediaBox 说明文件不可验（raw scan 与 pypdf 都失败）；不能跳过 A4 断言。
        raise Fail("PDF MediaBox unreadable (need pypdf or a parseable PDF): %s" % detail)
    width = abs(box[2] - box[0])
    height = abs(box[3] - box[1])
    detail["pageSizePt"] = [round(width, 2), round(height, 2)]
    if not (575 <= width <= 615 and 825 <= height <= 858):
        raise Fail("PDF page size not A4: %s" % detail)
    return detail


class Runner:
    def __init__(self, out, title_re, build_id=None, app_exe=None):
        self.out = Path(out)
        self.out.mkdir(parents=True, exist_ok=True)
        self.actions_path = self.out / "actions.jsonl"
        self.window = None
        self.title_re = title_re
        self.build_id = build_id
        self.app_exe = Path(app_exe) if app_exe else None
        self._shot_n = 0
        self.steps = {}
        self.step_meta = {}
        self.app_pid = None

    def log(self, **kw):
        kw["ts"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        with self.actions_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(kw, ensure_ascii=False) + "\n")
        print("[action]", json.dumps(kw, ensure_ascii=False), flush=True)

    def record(self, step, result, **detail):
        self.steps[step] = result
        self.step_meta[step] = {"result": result, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
        self.log(step=step, action="result", result=result, **detail)

    def connect(self, timeout=90):
        self.window = Desktop().find_window(title_re=self.title_re, timeout=timeout)
        self.window.activate()
        try:
            self.app_pid = self.window.raw.process_id()
        except Exception:
            self.app_pid = None
        return self.window

    def wait_ready(self, timeout=90):
        deadline = time.time() + timeout
        while time.time() < deadline:
            nav = self.try_find(name="任务", control_type="Button", timeout=1)
            if nav is not None and nav.enabled:
                return "business"
            for t in ("连接", "登录艺爪编程", "服务器地址", "用户名或邮箱", "本机"):
                if self.try_find(name=t, timeout=1) is not None:
                    return t
            time.sleep(1)
        raise Fail("app not ready (no content control found)")

    def wait_for_text(self, win, texts, timeout=15):
        """等窗口（None=主窗口）出现任一文本；返回命中的文本，超时返回 None。"""
        if isinstance(texts, str):
            texts = [texts]
        deadline = time.time() + timeout
        while time.time() < deadline:
            if win is None:
                for t in texts:
                    if self.try_find(name=t, timeout=1) is not None:
                        return t
                    if self.find_button_containing(t, timeout=1) is not None:
                        return t
            else:
                text = read_page_text(win)
                for t in texts:
                    if t in text:
                        return t
            time.sleep(0.3)
        return None

    def wait_rendered(self, win, timeout=25, stable_frames=3):
        """等窗口画面稳定：打印预览约 1.7s 才渲染，只等窗口标题会拍到白窗。"""
        deadline = time.time() + timeout
        prev = None
        stable = 0
        last = None
        while time.time() < deadline:
            try:
                win.activate()
            except Exception:
                pass
            time.sleep(0.3)
            try:
                img = win.screenshot().convert("L")
            except Exception as ex:
                last = str(ex)
                time.sleep(0.4)
                continue
            stat = validate_image(img)
            last = stat
            if not stat["ok"]:
                prev = None
                stable = 0
                time.sleep(0.4)
                continue
            cur = list(img.resize((64, 48)).getdata())
            if prev is not None and sum(abs(a - b) for a, b in zip(cur, prev)) <= 2 * len(cur):
                stable += 1
            else:
                stable = 0
            prev = cur
            if stable >= stable_frames:
                return stat
            time.sleep(0.4)
        raise Fail("window did not render/stabilize within %ss: %s" % (timeout, last))

    def shot(self, name, win=None, wait_for=None, attempts=3, wait_timeout=15):
        self._shot_n += 1
        raw = str(name)
        slug = re.sub(r"[^A-Za-z0-9._-]+", "-", raw).strip("-._") or "shot"
        if any(ord(c) > 127 for c in raw):
            slug += "-" + hashlib.sha1(raw.encode("utf-8")).hexdigest()[:6]
        p = self.out / ("%02d-%s.png" % (self._shot_n, slug))
        target = win or self.window
        last = None
        for _ in range(attempts):
            if wait_for is not None:
                if self.wait_for_text(win, wait_for, timeout=wait_timeout) is None:
                    last = "wait_for %r not seen in %ss" % (wait_for, wait_timeout)
                    continue
            try:
                target.activate()
            except Exception as ex:
                last = "activate failed: %s" % ex
            time.sleep(0.25)
            try:
                img = target.screenshot()
            except Exception as ex:
                last = "screenshot failed: %s" % ex
                time.sleep(0.4)
                continue
            stat = validate_image(img)
            if stat["ok"]:
                img.save(str(p))
                self.log(step=name, action="screenshot", result="pass",
                         detail={"file": p.name, **stat})
                return str(p)
            last = stat
            time.sleep(0.4)
        diag = {}
        try:
            diag["title"] = target.title()
        except Exception:
            pass
        try:
            diag["rect"] = target.rect()
        except Exception:
            pass
        raise Fail("screenshot %s invalid after %s attempts: %s (%s)" % (name, attempts, last, diag))

    def find(self, name=None, control_type=None, timeout=6, **criteria):
        return self.window.find(name=name, control_type=control_type, timeout=timeout, **criteria)

    def try_find(self, name=None, control_type=None, timeout=2, **criteria):
        try:
            return self.find(name=name, control_type=control_type, timeout=timeout, **criteria)
        except Exception:
            return None

    def find_button_containing(self, text, timeout=8):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for i in range(60):
                b = self.try_find(control_type="Button", found_index=i, timeout=1)
                if b is None:
                    break
                if text in (b.text or ""):
                    return b
            time.sleep(0.4)
        return None

    def has_text(self, text, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.try_find(name=text, timeout=1) is not None:
                return True
            time.sleep(0.4)
        return False

    def wait_any_text(self, texts, timeout=30):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for t in texts:
                if self.try_find(name=t, timeout=1) is not None:
                    return t
            time.sleep(0.5)
        return None

    def invoke(self, name, control_type="Button", expect=None, timeout=60):
        self.shot("before-%s" % name)
        e = self.find(name=name, control_type=control_type, timeout=8)
        if not e.enabled:
            raise Fail("%s disabled (rect=%s)" % (name, e.rect))
        method = "uia_invoke"
        try:
            e.raw.invoke()
        except Exception as ex:
            method = "real_click"
            self.log(step="%s-invoke-fallback" % name, action="note", result="pass", detail=str(ex)[:120])
            self.window.activate()
            Mouse.click(*e.center())
        if expect:
            found = self.wait_any_text(expect if isinstance(expect, list) else [expect], timeout)
            if found is None:
                raise Fail("invoke %s: expected %r not seen within %ss" % (name, expect, timeout))
        self.shot("after-%s" % name)
        self.log(step=name, action="invoke", method=method, expected=expect, result="pass")
        return True

    def invoke_element(self, e, name):
        if e is None:
            raise Fail("%s: element not found" % name)
        if not e.enabled:
            raise Fail("%s disabled (rect=%s)" % (name, e.rect))
        method = "uia_invoke"
        try:
            e.raw.invoke()
        except Exception as ex:
            method = "real_click"
            self.log(step="%s-invoke-fallback" % name, action="note", result="pass", detail=str(ex)[:120])
            self.window.activate()
            Mouse.click(*e.center())
        self.log(step=name, action="invoke", method=method, result="pass")
        return True

    def set_text(self, edit, text, name="edit", secret=False, loose=False):
        self.shot("before-input-%s" % name)
        edit.set_text(text)
        try:
            val = edit.value()
        except Exception:
            val = None
        self.shot("after-input-%s" % name)
        # secret=True：日志/stdout/异常一律不回显原值，只记长度（见 README「密钥安全」）。
        length = len(text) if text else 0
        if secret:
            ok = val is None or len(str(val)) > 0
            logged = "<redacted len=%d>" % length
        elif loose:
            # 多行/富文本控件读回会去掉换行（textarea），按去空白比较。
            ok = val is None or re.sub(r"\s+", "", text) in re.sub(r"\s+", "", str(val))
            logged = val
        else:
            ok = val is None or text in str(val)
            logged = val
        self.log(step="input-%s" % name, action="set_text", value=logged, result="pass" if ok else "fail")
        if not ok:
            if secret:
                raise Fail("set_text %s: value=<redacted len=%d>" % (name, length))
            raise Fail("set_text %s: value=%r" % (name, val))
        return val

    def controls(self, tag=""):
        """把当前窗口的可交互控件清单写进 actions.jsonl，供选择器校准（不参与判定）。"""
        out = {"tag": tag, "buttons": [], "edits": [], "links": [], "listitems": [],
               "documents": [], "texts": [], "checkboxs": [], "panes": []}
        for ct, key in (("Button", "buttons"), ("Edit", "edits"),
                        ("Hyperlink", "links"), ("ListItem", "listitems"),
                        ("Document", "documents"), ("Text", "texts"),
                        ("CheckBox", "checkboxs"), ("Pane", "panes")):
            for i in range(100):
                e = self.try_find(control_type=ct, found_index=i, timeout=1)
                if e is None:
                    break
                item = {"name": e.text, "enabled": e.enabled}
                try:
                    item["value"] = e.value()
                except Exception:
                    pass
                out[key].append(item)
        try:
            tree = self.window.ui_tree(depth=10)
            (self.out / ("uitree-%s.json" % tag)).write_text(
                json.dumps(tree, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass
        self.log(step="controls-%s" % tag, action="dump", result="pass", detail=out)
        return out

    def dump(self):
        self.connect()
        print(json.dumps({"title": self.window.title(), "rect": self.window.rect()}, ensure_ascii=False))
        self.try_find(control_type="Document", timeout=8)
        for i in range(30):
            b = self.try_find(control_type="Button", found_index=i, timeout=1)
            if b is None:
                break
            print("BTN", i, repr(b.text), b.rect, "enabled", b.enabled, flush=True)
        for i in range(6):
            e = self.try_find(control_type="Edit", found_index=i, timeout=1)
            if e is None:
                break
            print("EDIT", i, repr(e.text), e.rect, "value", repr(e.value()), flush=True)
        self.shot("dump")


def load_specs(phase):
    path = Path(__file__).with_name("expectations.json")
    data = json.loads(path.read_text(encoding="utf-8"))
    return data.get("phases", {}).get(phase, [])


def step(r, sid, fn, optional=False):
    try:
        detail = fn()
        r.record(sid, "pass", detail=detail)
        return True
    except Skip as ex:
        r.record(sid, "skip", detail=str(ex))
        return False
    except Exception as ex:
        r.record(sid, "fail", detail="%s: %s" % (type(ex).__name__, ex))
        return False


def aggregate(r, phase, specs, pdf_mode=None):
    rows = []
    for s in specs:
        sid = s["id"]
        required = s.get("required", not s.get("optional", False))
        if phase == "t5" and pdf_mode:
            # entry：只跑真实入口对话框证据；harness：只跑固定文件落盘门禁。
            if sid == "t5-export-pdf":
                required = pdf_mode == "harness"
            if sid == "t5-export-dialog":
                required = pdf_mode == "entry"
        res = r.steps.get(sid, "missing")
        if res == "missing":
            res = "fail" if required else "skip"
        rows.append({"id": sid, "desc": s.get("desc"), "required": required,
                     "expected": s.get("expected"), "result": res})
    required_fail = [x for x in rows if x["required"] and x["result"] != "pass"]
    return ("fail" if required_fail else "pass"), rows


def ensure_login(r, args):
    nav = r.try_find(name="任务", control_type="Button", timeout=2)
    if nav is not None and nav.enabled:
        return "already business"
    connect = r.try_find(name="连接", control_type="Button", timeout=2)
    if connect is not None and args.server_url:
        edit = r.find(control_type="Edit", found_index=0, timeout=6)
        r.set_text(edit, args.server_url, "server-url")
        r.invoke("连接", expect=None, timeout=30)
        time.sleep(4)
    if args.account and args.password:
        e0 = r.try_find(control_type="Edit", found_index=0, timeout=8)
        e1 = r.try_find(control_type="Edit", found_index=1, timeout=8)
        if e0 is None or e1 is None:
            raise Fail("login inputs not found")
        r.set_text(e0, args.account, "account")
        r.set_text(e1, args.password, "password", secret=True)
        r.invoke(LOGIN_BTN, expect=None, timeout=60)
        time.sleep(4)
    deadline = time.time() + 30
    while time.time() < deadline:
        nav = r.try_find(name="任务", control_type="Button", timeout=2)
        if nav is not None and nav.enabled:
            return "logged in"
        time.sleep(1)
    raise Fail("任务 nav not enabled after login")


def _work_area_for(hwnd):
    import win32api
    import win32con
    mon = win32api.MonitorFromWindow(hwnd, win32con.MONITOR_DEFAULTTONEAREST)
    return win32api.GetMonitorInfo(mon)["Work"]  # (left, top, right, bottom)


def _client_screen_rect(hwnd):
    import win32gui
    _, _, cw, ch = win32gui.GetClientRect(hwnd)
    ox, oy = win32gui.ClientToScreen(hwnd, (0, 0))
    return (ox, oy, ox + cw, oy + ch)


def _dpi_for(hwnd):
    try:
        import ctypes
        return int(ctypes.windll.user32.GetDpiForWindow(hwnd))
    except Exception:
        return 96


def _main_hwnd(r, require_visible=True, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        for w in windows_by_pid(r.app_pid):
            if re.search(r.title_re, w.get("title") or ""):
                if not require_visible or w.get("visible"):
                    return w["hwnd"]
        time.sleep(0.5)
    return None


def _window_metrics(r, hwnd):
    import win32con
    import win32gui
    return {
        "hwnd": int(hwnd),
        "outer": list(win32gui.GetWindowRect(hwnd)),
        "client": list(_client_screen_rect(hwnd)),
        "work": list(_work_area_for(hwnd)),
        "dpi": _dpi_for(hwnd),
        "zoomed": win32gui.GetWindowPlacement(hwnd)[1] == win32con.SW_SHOWMAXIMIZED,
        "visible": bool(win32gui.IsWindowVisible(hwnd)),
        "title": win32gui.GetWindowText(hwnd),
    }


def _assert_client_in_work(metrics, label):
    cl, ct, cr, cb = metrics["client"]
    wl, wt, wr, wb = metrics["work"]
    if not (cl >= wl - 1 and ct >= wt - 1 and cr <= wr + 1 and cb <= wb + 1):
        raise Fail("%s: client %s 不在 work area %s 内" % (label, metrics["client"], metrics["work"]))


def _min_track_size(hwnd):
    """WM_GETMINMAXINFO 的 ptMinTrackSize：用户拖动能达到的最小外框（物理像素）。"""
    import ctypes
    from ctypes import wintypes

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    class MINMAXINFO(ctypes.Structure):
        _fields_ = [
            ("ptReserved", POINT), ("ptMaxSize", POINT), ("ptMaxPosition", POINT),
            ("ptMinTrackSize", POINT), ("ptMaxTrackSize", POINT),
        ]

    mmi = MINMAXINFO()
    ctypes.windll.user32.SendMessageW(wintypes.HWND(hwnd), 0x0024, 0, ctypes.byref(mmi))
    return (int(mmi.ptMinTrackSize.x), int(mmi.ptMinTrackSize.y))


def _run_t4_min_size(r, args):
    import win32con
    import win32gui
    if r.app_pid is None:
        raise Fail("app pid unknown")
    hwnd = _main_hwnd(r, require_visible=True)
    if hwnd is None:
        raise Fail("main window not found by title %r" % r.title_re)
    before = _window_metrics(r, hwnd)
    # 该机走最大化分支：client 必须在 work area 内；标题栏要么在屏内，要么窗口已最大化。
    _assert_client_in_work(before, "首启")
    if not before["zoomed"] and before["outer"][1] < before["work"][1]:
        raise Fail("标题栏在 work area 外且未最大化: %s" % before)
    r.shot("t4-min-size-initial")
    # maximize → 用户还原：还原矩形必须还在屏内（验 restore size/position）。
    win32gui.ShowWindow(hwnd, win32con.SW_MAXIMIZE)
    time.sleep(1.0)
    zoomed = _window_metrics(r, hwnd)
    win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
    time.sleep(1.0)
    restored = _window_metrics(r, hwnd)
    _assert_client_in_work(restored, "还原")
    if restored["outer"][1] < restored["work"][1] - 1:
        raise Fail("还原后标题栏在 work area 外: %s" % restored)
    r.shot("t4-min-size-restored")
    # 用户拖动能达到的最小外框由 WM_GETMINMAXINFO.ptMinTrackSize 决定（SetWindowPos 不受它约束）。
    frame_w = (restored["outer"][2] - restored["outer"][0]) - (restored["client"][2] - restored["client"][0])
    frame_h = (restored["outer"][3] - restored["outer"][1]) - (restored["client"][3] - restored["client"][1])
    scale = before["dpi"] / 96.0
    exp_inner_w = round(1024 * scale)
    exp_inner_h = round(640 * scale)
    track = _min_track_size(hwnd)
    exp_track = (frame_w + exp_inner_w, frame_h + exp_inner_h)
    if abs(track[0] - exp_track[0]) > 2 or abs(track[1] - exp_track[1]) > 2:
        raise Fail("min track=%s 期望 %s（frame %sx%s, dpi %s）" % (list(track), list(exp_track), frame_w, frame_h, before["dpi"]))
    win32gui.SetWindowPos(hwnd, 0, restored["work"][0], restored["work"][1], track[0], track[1],
                          win32con.SWP_NOZORDER | win32con.SWP_NOACTIVATE)
    time.sleep(1.0)
    minsize = _window_metrics(r, hwnd)
    _assert_client_in_work(minsize, "最小尺寸")
    cw = minsize["client"][2] - minsize["client"][0]
    chh = minsize["client"][3] - minsize["client"][1]
    if (cw, chh) != (exp_inner_w, exp_inner_h):
        raise Fail("按 min track 摆放后 client=%sx%s，期望 %sx%s" % (cw, chh, exp_inner_w, exp_inner_h))
    r.shot("t4-min-size-min")
    return {"initial": before, "maximized": zoomed, "restored": restored,
            "minTrack": list(track), "frame": [frame_w, frame_h], "dpi": before["dpi"], "min": minsize}


def _kill_app_exe(path):
    import subprocess
    ps = ("Get-Process beecodeai-desktop -ErrorAction SilentlyContinue | "
          "Where-Object { $_.Path -eq '%s' } | Stop-Process -Force" % path)
    subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _run_t4_autostart(r, args):
    import subprocess
    if r.app_exe is None:
        raise Skip("no --app-exe")
    _kill_app_exe(str(r.app_exe))
    time.sleep(2)
    hidden = subprocess.Popen([str(r.app_exe), "--autostart"], close_fds=True)
    time.sleep(12)
    hidden_win = None
    for w in windows_by_pid(hidden.pid):
        if re.search(r.title_re, w.get("title") or ""):
            hidden_win = w
            break
    if hidden_win is None:
        raise Fail("--autostart 未创建主窗口")
    if hidden_win["visible"]:
        raise Fail("--autostart 窗口应隐藏，实际 visible=true")
    # 第二实例触发 single-instance plugin → 首实例显示 + 最大化。
    subprocess.Popen([str(r.app_exe)], close_fds=True)
    deadline = time.time() + 20
    visible = None
    while time.time() < deadline:
        for w in windows_by_pid(hidden.pid):
            if re.search(r.title_re, w.get("title") or "") and w["visible"]:
                visible = w
                break
        if visible:
            break
        time.sleep(0.5)
    if visible is None:
        raise Fail("第二实例未恢复显示主窗口")
    time.sleep(1.5)
    metrics = _window_metrics(r, visible["hwnd"])
    r.shot("t4-autostart-restored")
    work_w = metrics["work"][2] - metrics["work"][0]
    narrow = (work_w - 16) < 1024
    if narrow and not metrics["zoomed"]:
        raise Fail("窄工作区(%s)第二实例恢复后未最大化: %s" % (work_w, metrics))
    _assert_client_in_work(metrics, "autostart")
    _kill_app_exe(str(r.app_exe))
    return {"hidden": hidden_win, "restored": metrics, "narrowWorkArea": narrow}


def run_t4(r, args):
    r.connect()
    r.wait_ready()
    step(r, "t4-login", lambda: ensure_login(r, args), optional=True)
    step(r, "t4-nav-任务", lambda: r.invoke("任务", expect=None, timeout=20), optional=True)
    step(r, "t4-nav-我的", lambda: r.invoke("我的", expect=None, timeout=20), optional=True)

    def control_panel():
        r.invoke("本机", expect=None, timeout=20)
        state = r.wait_any_text(["配置码", "运行中", "已停止", "已连接"], timeout=60)
        r.shot("t4-control-panel")
        if state is None:
            names = []
            for i in range(40):
                b = r.try_find(control_type="Button", found_index=i, timeout=1)
                if b is None:
                    break
                names.append(b.text)
            raise Fail("control panel state text not found; buttons=%r" % names)
        return {"state": state}

    step(r, "t4-control-panel-visible", control_panel)

    def save_config():
        if not args.config_code:
            raise Skip("no --config-code")
        # 已配置时配置卡默认收起，先点「重新配置」展开；未配置时输入框直接可见。
        reconfig = r.try_find(name="重新配置", control_type="Button", timeout=2)
        if reconfig is not None:
            r.invoke_element(reconfig, "重新配置")
            time.sleep(1)
        edit = r.find(control_type="Edit", found_index=0, timeout=8)
        r.set_text(edit, args.config_code, "config-code")
        r.invoke("保存并重启", expect=None, timeout=200)
        # 新装机器的 daemon install + 健康检查可能要几分钟，保存期间是进度弹窗盖住页面。
        # 失败弹窗必须先识别：只等「运行中」会把真失败伪装成 420s 超时（实测踩过）。
        deadline = time.time() + 420
        found = None
        while time.time() < deadline:
            if r.try_find(name="保存配置失败", timeout=1) is not None:
                r.shot("t4-save-failure")
                raise Fail("保存配置失败弹窗出现（保存配置失败）")
            hit = r.wait_any_text(["运行中", "已停止"], timeout=2)
            if hit is not None:
                found = hit
                break
        if found is None:
            raise Fail("no 运行中/已停止 after 保存并重启")
        r.shot("t4-saved")
        return {"state": found}

    step(r, "t4-saved", save_config)

    def connected():
        if not r.has_text("运行中", timeout=30):
            raise Fail("state 运行中 not seen")
        if not r.has_text("已连接", timeout=60):
            raise Fail("Server 连接 已连接 not seen")
        return "运行中+已连接"

    step(r, "t4-connected", connected)
    step(r, "t4-stop", lambda: r.invoke("停止", expect="已停止", timeout=120))
    step(r, "t4-start", lambda: r.invoke("启动", expect="运行中", timeout=240))
    step(r, "t4-restart", lambda: r.invoke("重启", expect="运行中", timeout=240))

    def quit_app():
        pid = r.app_pid
        # .quit 由 quit_daemon 写在接入器目录（%LOCALAPPDATA%\BeeCodeAI-<deployment>），
        # 不是桌面 current 目录；路径规则跟 host paths::quit_marker_path 保持同源。
        marker = (Path(os.environ.get("LOCALAPPDATA", "")) /
                  ("BeeCodeAI-%s" % args.deployment)) / ".quit"
        r.invoke("停止服务并退出", expect=None, timeout=30)
        time.sleep(1)
        for label in ("确定退出", "确认退出"):
            b = r.try_find(name=label, control_type="Button", timeout=4)
            if b is not None and b.enabled:
                r.invoke_element(b, "确定退出")
                break
        deadline = time.time() + 90
        while time.time() < deadline and pid_alive(pid):
            time.sleep(1)
        time.sleep(1)
        window_gone = True
        try:
            Desktop().find_window(title_re=r.title_re, timeout=2)
            window_gone = False
        except Exception:
            window_gone = True
        try:
            Keyboard.hotkey("win", "d")
            time.sleep(1.5)
        except Exception:
            pass
        desktop_shot = r.out / ("%02d-t4-quit-desktop.png" % (r._shot_n + 1))
        try:
            img = Desktop().screenshot()
            stat = validate_image(img)
            img.save(str(desktop_shot))
            r._shot_n += 1
            r.log(step="t4-quit-desktop", action="screenshot", result="pass" if stat["ok"] else "fail",
                  detail={"file": desktop_shot.name, **stat})
        except Exception as ex:
            r.log(step="t4-quit-desktop", action="screenshot", result="fail", detail=str(ex)[:150])
        detail = {"marker": marker.is_file(), "markerPath": str(marker), "appPid": pid,
                  "desktopShot": desktop_shot.name, "windowGone": window_gone,
                  "pidAlive": pid_alive(pid), "hkcuRun": run_entry_exists(args.run_entry)}
        if not detail["marker"] or detail["pidAlive"] or not window_gone:
            raise Fail("quit incomplete: %s" % detail)
        return detail

    step(r, "t4-min-size", lambda: _run_t4_min_size(r, args))
    step(r, "t4-quit", quit_app)
    step(r, "t4-autostart", lambda: _run_t4_autostart(r, args))


def open_pinned_task(r):
    r.invoke("任务", expect=None, timeout=20)
    time.sleep(1.5)
    target = None
    for i in range(80):
        b = r.try_find(control_type="Button", found_index=i, timeout=1)
        if b is None:
            break
        if "置顶的示例任务" in (b.text or ""):
            target = b
            break
    if target is None:
        raise Fail("pinned task button not found")
    r.invoke_element(target, "打开置顶示例任务")
    time.sleep(3)
    return True


def ensure_detail(r):
    """确保任务详情（含 t5-* 附件）在前台；必要时重新打开置顶任务。"""
    if r.try_find(name="t5-export", control_type="Hyperlink", timeout=3) is not None:
        return True
    open_pinned_task(r)
    if r.try_find(name="t5-export", control_type="Hyperlink", timeout=8) is not None:
        return True
    raise Fail("task detail with attachments not available")


def save_as(dialog, path):
    try:
        dialog.activate()
    except Exception:
        pass
    time.sleep(0.5)
    # 原生「另存为」接受 SendInput：Alt+N 聚焦文件名，全选后输入，Enter 提交。
    # 不用 control_type=Edit/auto_id 硬定位（文件列表「修改日期」列会被误抓）。
    try:
        Keyboard.hotkey("alt", "n")
        time.sleep(0.4)
        Keyboard.hotkey("ctrl", "a")
        Keyboard.type_text(path)
        time.sleep(0.6)
        Keyboard.press("enter")
    except Exception as ex:
        print("[save_as] keyboard error:", ex, flush=True)
    time.sleep(1.5)
    for label in ("保存(S)", "保存", "Save"):
        try:
            b = dialog.find(name=label, control_type="Button", timeout=2)
        except Exception:
            continue
        if b is not None and b.enabled:
            try:
                b.raw.invoke()
            except Exception:
                pass
            break
    return True


def click_containing_any(r, text, timeout=15):
    if not text:
        raise Fail("click_containing_any: empty text")
    deadline = time.time() + timeout
    disabled = []
    while time.time() < deadline:
        candidates = []
        for ct in ("Button", "ListItem", "Hyperlink"):
            for i in range(80):
                e = r.try_find(control_type=ct, found_index=i, timeout=1)
                if e is None:
                    break
                name = e.text or ""
                if text in name:
                    if e.enabled:
                        candidates.append((name, e))
                    else:
                        try:
                            disabled.append((name, tuple(e.rect())))
                        except Exception:
                            disabled.append((name, None))
        # 精确匹配优先（如模型 id dsmodel 不能被 dsmodel-xxx 抢先）
        for name, e in candidates:
            if name.strip() == text:
                r.invoke_element(e, text)
                return True
        if candidates:
            r.invoke_element(candidates[0][1], text)
            return True
        time.sleep(1)
    if disabled:
        raise Fail("no enabled control containing %r; found but disabled: %s"
                   % (text, disabled[:3]))
    raise Fail("no control containing %r" % text)


def external_browser(r, args):
    """系统浏览器：内置模型 tab -> 登录/切换 CodeBuddy -> 国内站 -> 系统 Edge。

    判据 = Edge 地址栏(active tab) URL host 命中 CodeBuddy 国内站登录 host，而不是
    「新顶层窗口差集」：Edge 已在运行时 open_external 复用窗口、只开新标签。
    """
    # 上一步用系统浏览器打开外链后 Edge 抢了前台；先激活 App，避免 UIA 枚举到的是非前台窗口。
    try:
        r.window.activate()
        time.sleep(1)
    except Exception:
        pass
    click_containing_any(r, "我的"); time.sleep(1)
    click_containing_any(r, "智能体"); time.sleep(2)
    r.shot("t5-browser-agents")
    click_containing_any(r, "验收 CodeBuddy"); time.sleep(2)
    r.shot("t5-browser-agent-form")
    click_containing_any(r, "Provider ("); time.sleep(2)
    r.shot("t5-browser-drawer")
    click_containing_any(r, "内置模型"); time.sleep(2)
    r.shot("t5-browser-builtin")
    click_containing_any(r, "CodeBuddy"); time.sleep(2)
    r.shot("t5-browser-codebuddy")

    before_urls = edge_urls()
    before_procs = edge_process_creation()
    click_epoch = time.time()
    click_containing_any(r, "国内站")

    # 前断言：authStart 成功（UI 进入「请在浏览器完成登录」），区分「authStart 没拿到链接」
    # 与「open_external 没拉起 Edge」。
    ui_hit = r.wait_for_text(r.window, ["请在浏览器完成 CodeBuddy 登录", "重新打开登录页面"],
                             timeout=15)
    r.shot("t5-browser-after")
    if ui_hit is None:
        raise Fail("authStart did not reach browser-login prompt; ui=%r"
                   % read_page_text(r.window)[:200])

    deadline = time.time() + 20
    matched = None
    while time.time() < deadline:
        for w in edge_windows():
            url = read_edge_address_bar(w)
            if not url or not is_auth_url(url):
                continue
            if before_urls.get(w.handle) == url:  # 同窗口点击前就是这个 URL
                continue
            if url in before_urls.values():       # 复用上一轮残留的同一 URL
                continue
            matched = (w, url)
            break
        if matched:
            break
        time.sleep(0.5)

    after_procs = edge_process_creation()
    new_pids = sorted(p for p, t in after_procs.items()
                      if p not in before_procs or (t and t >= click_epoch - 1))
    detail = {
        "expectedHost": EDGE_AUTH_HOST,
        "clickEpoch": click_epoch,
        "beforeUrls": before_urls,
        "afterUrls": edge_urls(),
        "newMsedgePids": new_pids,
        "newMsedgeProc": {str(p): after_procs.get(p) for p in new_pids},
        "uiText": read_page_text(r.window)[:200],
    }
    if not matched:
        raise Fail("no Edge address bar URL matched auth host after 国内站: %s" % detail)
    win, url = matched
    detail["url"] = url
    detail["host"] = host_of(url)
    r.shot("t5-edge-browser", win=win)
    return detail


def run_size(r, args):
    r.connect()
    r.wait_ready()
    step(r, "t4-min-size", lambda: _run_t4_min_size(r, args))
    step(r, "t4-autostart", lambda: _run_t4_autostart(r, args))


def run_t5(r, args):
    r.connect()
    r.wait_ready()
    step(r, "t5-login", lambda: ensure_login(r, args), optional=True)
    step(r, "t5-open-task", lambda: open_pinned_task(r), optional=True)

    def download():
        r.find(name="t5-download", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(2)
        sheet = r.find_button_containing("下载", timeout=10)
        r.invoke_element(sheet, "下载")
        time.sleep(2)
        dlg = Desktop().find_window(title_re="另存为|Save As", timeout=20)
        r.shot("t5-save-dialog", win=dlg)
        target = r.out / "t5-download.zip"
        try:
            save_as(dlg, str(target))
        except Exception as ex:
            r.log(step="save-as", action="note", result="pass", detail=str(ex)[:150])
        deadline = time.time() + 15
        while time.time() < deadline and not target.exists():
            time.sleep(0.5)
        if not target.exists():
            raise Fail("t5-download.zip not written")
        data = target.read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        detail = {"file": str(target), "size": len(data), "sha256": sha, "match": data == DOWNLOAD_FIXTURE}
        if data != DOWNLOAD_FIXTURE:
            raise Fail("download content mismatch: %s" % detail)
        try:
            Keyboard.press("escape")
        except Exception:
            pass
        time.sleep(0.5)
        r.shot("t5-download-done")
        return detail

    step(r, "t5-save-dialog", download)

    def trigger_export():
        ensure_detail(r)
        r.find(name="t5-export", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(2)
        r.shot("t5-export-preview", wait_for="关闭预览")
        more = r.find_button_containing("更多操作", timeout=10)
        if more is None:
            raise Fail("更多操作 button not found")
        r.invoke_element(more, "更多操作")
        time.sleep(1)
        r.shot("t5-export-popover", wait_for="导出 PDF")
        export_btn = r.find_button_containing("导出", timeout=8)
        if export_btn is None:
            raise Fail("导出 PDF button not found in popover")
        r.invoke_element(export_btn, "导出 PDF")

    def find_preview_close(timeout=3):
        deadline = time.time() + timeout
        while time.time() < deadline:
            btn = r.try_find(name="关闭预览", control_type="Button", timeout=1)
            if btn is not None:
                return btn
            # WebView2 UIA 有时把预览右上角关闭图标暴露为『关闭』；按窄宽度避开对话框的大按钮。
            for i in range(8):
                btn = r.try_find(name="关闭", control_type="Button", found_index=i, timeout=1)
                if btn is None:
                    break
                try:
                    left, _top, right, _bottom = btn.rect
                    if right - left <= 160:
                        return btn
                except Exception:
                    pass
            time.sleep(0.3)
        return None

    def close_preview():
        btn = find_preview_close(3)
        if btn is not None:
            try:
                r.invoke_element(btn, "关闭预览")
            except Exception:
                pass
        time.sleep(0.5)

    def close_print_window(timeout=2):
        # Windows 打印窗口不再自动关（44193 P1a）：成败都由本 step 关窗/清理。
        try:
            find_owned_window(r.app_pid, PRINT_WINDOW_TITLE, timeout=timeout).close()
        except Exception:
            pass

    def dismiss_export_notice():
        # 导出完成后应用会弹「已打开打印对话框」提示（webPrinted 分支），挡住任务页和后续外链步骤。
        # 该提示的关闭按钮占满对话框宽度；预览右上角关闭图标同样暴露为『关闭』，按宽度区分。
        deadline = time.time() + 3
        btn = None
        while time.time() < deadline and btn is None:
            for i in range(8):
                candidate = r.try_find(name="关闭", control_type="Button", found_index=i, timeout=1)
                if candidate is None:
                    break
                try:
                    left, _top, right, _bottom = candidate.rect
                    if right - left > 200:
                        btn = candidate
                        break
                except Exception:
                    pass
            if btn is None:
                time.sleep(0.2)
        if btn is not None:
            try:
                r.invoke_element(btn, "关闭导出提示")
            except Exception:
                pass
            time.sleep(0.5)

    def export_dialog():
        try:
            trigger_export()
            win = find_owned_window(r.app_pid, PRINT_WINDOW_TITLE, timeout=20)
            stat = r.wait_rendered(win, timeout=25)
            r.shot("t5-export-dialog", win=win)
            return {"window": PRINT_WINDOW_TITLE, "variance": stat.get("variance")}
        finally:
            close_print_window()
            dismiss_export_notice()
            close_preview()

    def export_pdf_file():
        target = r.out / "pdf" / PDF_TARGET_NAME
        try:
            trigger_export()
            try:
                if target.exists():
                    target.unlink()
            except Exception:
                pass
            size = wait_file_stable(target, timeout=120)
            if size is None:
                raise Fail("t5-export.pdf not written/stable at %s" % target)
            return assert_pdf_file(target)
        finally:
            close_print_window()
            dismiss_export_notice()
            close_preview()

    if args.pdf_mode == "entry":
        step(r, "t5-export-dialog", export_dialog)
        r.record("t5-export-pdf", "skip", detail="entry mode: dialog evidence only")
    else:
        step(r, "t5-export-pdf", export_pdf_file)
        r.record("t5-export-dialog", "skip", detail="harness mode: file gate only")

    def external_link():
        try:
            ensure_detail(r)
        except Exception as ex:
            r.log(step="t5-ensure-detail", action="note", result="pass", detail=str(ex)[:150])
        link = r.find(name="t5-link", control_type="Hyperlink", timeout=8)
        expected_url = (link.value() or "").strip()
        if not expected_url.startswith(("http://", "https://")):
            raise Fail("t5-link has no readable http(s) href: %r" % expected_url)
        host = host_of(expected_url)
        expected_netloc = urlparse(expected_url).netloc
        # 左键回归：任务详情里的外链仍进 iframe 预览，不直接跳浏览器。
        link.click(real=True)
        preview = find_preview_close(8)
        if preview is None:
            raise Fail("left-click t5-link did not open the in-app iframe preview")
        r.shot("t5-link-preview")
        r.invoke_element(preview, "关闭预览")
        time.sleep(0.8)
        link = r.find(name="t5-link", control_type="Hyperlink", timeout=8)
        r.window.activate()
        time.sleep(0.4)
        x, y = link.center()
        Mouse.click(int(x), int(y), button="right")
        time.sleep(1.0)
        menu = (
            r.try_find(name="访问网页", control_type="Button", timeout=4)
            or r.find_button_containing("访问网页", timeout=6)
        )
        if menu is None:
            raise Fail("right-click t5-link did not show the in-app Chinese link panel")
        if r.try_find(name="复制链接", control_type="Button", timeout=2) is None:
            raise Fail("right-click t5-link panel is missing 复制链接")
        r.shot("t5-link-context-menu")
        # 系统默认浏览器（Edge）：点击前不能已停在目标 URL，点击后地址栏必须命中目标，证明是本次点击导致导航。
        # WebView/Edge UIA 的地址栏值可能省略 http:// 与尾部斜杠，按 netloc+path+query 归一化比对。
        def normalized_url(value):
            parsed = urlparse(value if '://' in value else 'http://' + value)
            return (parsed.netloc.lower(), parsed.path.rstrip('/'), parsed.query, parsed.fragment)

        target_key = normalized_url(expected_url)
        before_urls = edge_urls()
        preexisting = [
            (w.handle, url)
            for w in edge_windows()
            for url in [read_edge_address_bar(w)]
            if url and normalized_url(url) == target_key
        ]
        if preexisting:
            raise Fail("Edge already shows the target URL before click: %r; close stale Edge tabs and rerun" % preexisting)
        r.invoke_element(menu, "访问网页")
        deadline = time.time() + 20
        matched = None
        while time.time() < deadline:
            for w in edge_windows():
                url = read_edge_address_bar(w)
                if not url or normalized_url(url) != target_key:
                    continue
                if before_urls.get(w.handle) == url:
                    continue
                matched = (w, url)
                break
            if matched:
                break
            time.sleep(0.5)
        if not matched:
            raise Fail("no Edge window loaded the exact external link after click: expected=%r before=%r after=%r"
                       % (expected_url, before_urls, edge_urls()))
        win, url = matched
        app_link = [w for w in windows_by_pid(r.app_pid) if (w.get("title") or "") in (host, expected_url)]
        if app_link:
            raise Fail("unexpected in-app link window: %r" % app_link)
        r.shot("t5-link-browser", win=win)
        return {"host": host, "expectedUrl": expected_url, "url": url,
                "beforeUrls": before_urls, "afterUrls": edge_urls()}

    step(r, "t5-external-link", external_link)

    step(r, "t5-external-browser", lambda: external_browser(r, args))


# ---------- llm 相位：真实 LLM Provider / 自检 / 会话逐步证据 ----------
# 目标：桌面 UI 创建自配 Provider -> 自检三态 -> 编辑 Agent 模型 -> 真实会话 -> 会话信息「实际模型」。
# 一次 run.cmd llm 顺序执行全部 step，每步 shot()；--only 仅用于对已启动 app 的单步调试。
LLM_PROVIDER_NAME = "验收真实 DeepSeek"


def read_edit(r, names, index=None, timeout=6):
    """按候选 accessible name 找 Edit；找不到退回 found_index。"""
    for n in names:
        e = r.try_find(name=n, control_type="Edit", timeout=1)
        if e is not None:
            return e
    if index is not None:
        e = r.try_find(control_type="Edit", found_index=index, timeout=timeout)
        if e is not None:
            return e
    raise Fail("Edit not found: names=%r index=%s" % (names, index))


def wait_screen_text(r, texts, timeout=30):
    return r.wait_for_text(r.window, texts, timeout=timeout)


def close_drawer(r):
    try:
        Keyboard.press("escape")
    except Exception:
        pass
    time.sleep(0.8)


def type_lines(r, edit, lines, name):
    if any(not isinstance(x, str) or not x for x in lines):
        raise Fail("type_lines %s: empty/None line %r (--only missing --secrets-file/--ds-model)" % (name, lines))
    """多行 textarea：逐行 type_text + Enter（winops type_text 的 \n 不进 textarea）。"""
    r.shot("before-input-%s" % name)
    edit.focus_click()
    Keyboard.hotkey("ctrl", "a")
    for i, line in enumerate(lines):
        if i:
            Keyboard.press("enter")
        Keyboard.type_text(line)
    time.sleep(0.4)
    try:
        val = edit.value()
    except Exception:
        val = None
    r.shot("after-input-%s" % name)
    compact = re.sub(r"\s+", "", "".join(lines))
    ok = val is None or compact in re.sub(r"\s+", "", str(val))
    r.log(step="input-%s" % name, action="set_text", value=val, result="pass" if ok else "fail")
    if not ok:
        raise Fail("type_lines %s: value=%r" % (name, val))
    return val


def page_has_text(r, text, timeout=15):
    """在控件文本里找子串（去空白）；用于断言 prompt/回复真的出现在页面。"""
    needle = re.sub(r"\s+", "", text)[:12]
    if not needle:
        return True
    deadline = time.time() + timeout
    while time.time() < deadline:
        for ct in ("Text", "Document", "Edit", "Button", "Hyperlink"):
            for i in range(150):
                e = r.try_find(control_type=ct, found_index=i, timeout=1)
                if e is None:
                    break
                if needle in re.sub(r"\s+", "", e.text or ""):
                    return True
        time.sleep(0.5)
    return False


def click_comment_editor(r):
    """MentionEditor 是 contenteditable，UIA 不暴露 Edit；点 placeholder 聚焦。"""
    ph = r.try_find(name="输入评论...", control_type="Text", timeout=5)
    x = y = None
    if ph is not None:
        try:
            x, y = ph.center()
        except Exception:
            x = y = None
    if x is None:
        left, top, right, bottom = window_rect(r)
        x, y = (left + right) // 2, bottom - 130
    Mouse.click(x, y)
    time.sleep(0.5)


def type_comment(r, text):
    click_comment_editor(r)
    Keyboard.type_text(text)
    time.sleep(0.6)


def click_row(r, label, types=("Button", "ListItem", "Hyperlink"), timeout=8):
    """列表行用真实鼠标点（UIA invoke 对 ListItem 可能只是选中，不触发 onClick）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for ct in types:
            for i in range(40):
                e = r.try_find(control_type=ct, found_index=i, timeout=1)
                if e is None:
                    break
                if label in (e.text or "") and e.enabled:
                    try:
                        e.click(real=True)
                        return True
                    except Exception:
                        try:
                            e.focus_click()
                            return True
                        except Exception:
                            continue
        time.sleep(0.5)
    raise Fail("row %r not found" % label)


def find_comment_editor(r, timeout=8):
    """任务详情页底部评论编辑器：MentionEditor 是 contenteditable，
    placeholder 走 CSS，UIA name 可能取不到；退化为页面最后一个 Edit。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for ct in ("Edit", "Document"):
            e = r.try_find(name="输入评论...", control_type=ct, timeout=1)
            if e is not None:
                return e
        last = None
        for i in range(40):
            e = r.try_find(control_type="Edit", found_index=i, timeout=1)
            if e is None:
                break
            last = e
        if last is not None:
            return last
        time.sleep(1)
    raise Fail("comment editor not found")


def window_rect(r):
    rect = r.window.rect()
    if hasattr(rect, "left"):
        return rect.left, rect.top, rect.right, rect.bottom
    return tuple(rect)


def click_header_icon(r, timeout=10):
    """点顶栏右侧的无名图标按钮（如 /models 的 Plus 创建按钮，UIA name 为空）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for i in range(40):
            e = r.try_find(control_type="Button", found_index=i, timeout=1)
            if e is None:
                break
            if (e.text or "").strip() or not e.enabled:
                continue
            try:
                rl, rt, rr, rb = e.rect()
            except Exception:
                continue
            # 顶栏右侧的无名图标（/models 的 Plus 创建按钮）
            if rt < 200 and rl > 700:
                r.invoke_element(e, "header-icon")
                return True
        time.sleep(0.6)
    # UIA 未暴露时按窗口右上角坐标兜底（README：坐标点击仅兜底且前后截图）。
    try:
        left, top, right, bottom = window_rect(r)
        r.shot("before-header-icon-click")
        Mouse.click(right - 48, top + 62)
        time.sleep(1.0)
        r.shot("after-header-icon-click")
        return True
    except Exception as ex:
        raise Fail("header icon button not found: %s" % ex)


def run_llm(r, args):
    r.connect()
    r.wait_ready()
    only = args.only

    def maybe(sid, fn, optional=False):
        if only and only != sid:
            return
        step(r, sid, fn, optional=optional)

    def setup_login():
        state = r.wait_ready()
        r.shot("llm-setup-login")
        return {"readyState": state, "serverUrl": args.server_url}

    maybe("llm-setup-login", setup_login)
    maybe("llm-login", lambda: ensure_login(r, args))

    def home():
        nav = r.wait_any_text(["任务", "我的"], timeout=30)
        r.shot("llm-home")
        return {"nav": nav}

    maybe("llm-home", home)

    def open_create():
        click_containing_any(r, "我的")
        time.sleep(1.0)
        click_containing_any(r, "模型")
        time.sleep(1.5)
        try:
            click_containing_any(r, "创建模型配置", timeout=5)
        except Fail:
            click_header_icon(r)
        time.sleep(1.5)
        r.shot("llm-open-create")
        r.controls("provider-create")
        return True

    maybe("llm-open-create", open_create)

    def fill_form():
        # Chromium 下 5 个 Edit 的 UIA name 为空，只能按 DOM 顺序：
        # 0=名称 1=API Key 2=OpenAI 3=Anthropic 4=模型ID（排序是 Spinner，不是 Edit）。
        r.controls("provider-form")
        r.set_text(read_edit(r, [], index=0), args.provider_name, "provider-name")
        r.set_text(read_edit(r, [], index=2), args.openai_url, "provider-openai-url")
        r.set_text(read_edit(r, [], index=3), args.anthropic_url, "provider-anthropic-url")
        type_lines(r, read_edit(r, [], index=4),
                   [args.ds_model, args.nonexistent_model], "provider-model-ids")
        r.shot("llm-fill-form")
        return {"provider": args.provider_name, "models": [args.ds_model, args.nonexistent_model]}

    maybe("llm-fill-form", fill_form)

    def fill_key():
        if not args.api_key:
            raise Fail("missing provider API key (WINOP_PROVIDER_API_KEY / --secrets-file)")
        r.set_text(read_edit(r, [], index=1), args.api_key, "provider-api-key", secret=True)
        r.shot("llm-fill-key")
        return True

    maybe("llm-fill-key", fill_key)

    def selftest_select():
        click_containing_any(r, "自检")
        time.sleep(0.8)
        r.shot("llm-selftest-select")
        r.controls("selftest-sheet")
        return True

    maybe("llm-selftest-select", selftest_select)

    def selftest_running():
        click_containing_any(r, args.ds_model)
        time.sleep(0.2)
        r.shot("llm-selftest-running", attempts=1, wait_timeout=1)
        return True

    maybe("llm-selftest-running", selftest_running, optional=True)

    def selftest_success():
        hit = wait_screen_text(r, ["结果：通过"], timeout=90)
        r.shot("llm-selftest-success")
        if hit is None:
            raise Fail("self-test success not seen: %r" % read_page_text(r.window)[:200])
        return {"hit": hit, "modelId": args.ds_model}

    maybe("llm-selftest-success", selftest_success)

    def selftest_failure():
        click_containing_any(r, "更换模型")
        time.sleep(0.8)
        click_containing_any(r, args.nonexistent_model)
        time.sleep(0.5)
        hit = wait_screen_text(r, ["结果：失败"], timeout=90)
        r.shot("llm-selftest-failure")
        if hit is None:
            raise Fail("self-test failure not seen: %r" % read_page_text(r.window)[:200])
        return {"hit": hit, "modelId": args.nonexistent_model}

    maybe("llm-selftest-failure", selftest_failure)

    def save_provider():
        close_drawer(r)
        type_lines(r, read_edit(r, [], index=4), [args.ds_model], "provider-model-ids")
        click_containing_any(r, "创建")
        hit = wait_screen_text(r, [args.provider_name], timeout=30)
        r.shot("llm-save-provider")
        if hit is None:
            raise Fail("provider %r not listed after save: %r" % (args.provider_name, read_page_text(r.window)[:200]))
        return {"provider": args.provider_name}

    maybe("llm-save-provider", save_provider)

    def edit_agent():
        # 先到「我的」，dump 后按行真实鼠标点「智能体」。
        # 关掉可能的 sheet/toast，dump 左栏；重试进入 Agent 列表。
        try:
            Keyboard.press("escape")
        except Exception:
            pass
        time.sleep(0.8)
        r.shot("llm-agent-entry")
        nav = r.controls("nav")
        nav_names = [(b.get("name") or "").strip() for b in nav.get("buttons", [])]
        reached = False
        for attempt in range(3):
            try:
                click_row(r, "智能体", timeout=6)
            except Fail:
                try:
                    click_row(r, "我的", timeout=6)
                    time.sleep(1.2)
                    r.shot("llm-me-page")
                    r.controls("me-page")
                    click_row(r, "智能体", timeout=6)
                except Fail:
                    pass
            deadline = time.time() + 10
            while time.time() < deadline:
                if r.try_find(name="创建智能体", control_type="Button", timeout=1) is not None:
                    reached = True
                    break
                time.sleep(0.5)
            if reached:
                break
            try:
                Keyboard.press("escape")
            except Exception:
                pass
            time.sleep(0.6)
        r.shot("llm-agents")
        r.controls("agents-page")
        if not reached:
            raise Fail("agent list not reached; nav=%r; page=%r" % (nav_names, read_page_text(r.window)[:200]))
        # 列表项可能超出可视区，用 UIA invoke（真实坐标点在屏外会点空）。
        click_containing_any(r, args.conversation_agent, timeout=10)
        deadline = time.time() + 15
        form_ok = False
        while time.time() < deadline:
            if r.try_find(name=args.conversation_agent, control_type="Edit", timeout=1) is not None:
                form_ok = True
                break
            time.sleep(0.5)
        time.sleep(1.0)
        r.shot("llm-agent-form")
        info = r.controls("agent-form")
        if not form_ok:
            raise Fail("agent form not shown: %r" % read_page_text(r.window)[:200])
        # 从 dump 取模型行按钮名（形如 "模型 <provider> · <model>"），按全名点，避开左栏 "模型"。
        names = [(b.get("name") or "").strip() for b in info.get("buttons", [])]
        model_name = None
        for nm in names:
            if "·" in nm or nm.startswith("自配") or nm.startswith("内置"):
                model_name = nm
                break
        if model_name is None:
            for nm in names:
                if "DeepSeek" in nm or "dsmodel" in nm:
                    model_name = nm
                    break
        if model_name is None:
            raise Fail("model row not found (provider=%r model=%r); buttons=%r" % (args.provider_name, args.ds_model, names))
        click_containing_any(r, model_name, timeout=8)
        time.sleep(1.0)
        r.shot("llm-model-selector")
        r.controls("model-selector")
        # 两级：先 Provider，再模型；若直接列出模型则跳过。
        if args.provider_name:
            try:
                pv = r.find_button_containing(args.provider_name)
                r.invoke_element(pv, args.provider_name)
                time.sleep(0.8)
                r.shot("llm-model-selector-provider")
                r.controls("model-selector-provider")
            except Fail:
                pass
        btn = r.find_button_containing(args.ds_model)
        r.invoke_element(btn, args.ds_model)
        time.sleep(0.8)
        r.shot("llm-agent-model")
        close_drawer(r)
        click_containing_any(r, "保存")
        time.sleep(1.5)
        r.shot("llm-agent-saved")
        return {"provider": args.provider_name, "model": args.ds_model, "agent": args.conversation_agent}

    maybe("llm-edit-agent", edit_agent)

    def task_send():
        click_containing_any(r, "任务")
        time.sleep(1.5)
        open_pinned_task(r)
        time.sleep(2)
        r.shot("llm-task-open")
        r.controls("task-detail")
        # 评论里 @ 智能体才会派发会话；先插入 mention，再写 prompt。
        try:
            click_containing_any(r, "@ 成员", timeout=6)
            time.sleep(1.0)
            r.shot("llm-mention-picker")
            r.controls("mention-picker")
            click_containing_any(r, args.conversation_agent, timeout=6)
            time.sleep(0.6)
        except Fail:
            click_comment_editor(r)
            Keyboard.type_text("@" + args.conversation_agent + " ")
            time.sleep(1.0)
            try:
                Keyboard.press("enter")
            except Exception:
                pass
        # mention 插入后编辑器仍有焦点：End 到 chip 之后直接写 prompt。
        Keyboard.press("end")
        time.sleep(0.2)
        Keyboard.type_text(args.prompt)
        time.sleep(0.6)
        # 发送按钮仍 disabled 说明 prompt 没进编辑器；重试点编辑器再输。
        send = r.try_find(name="发送（Ctrl/⌘Enter）", control_type="Button", timeout=2)
        if send is None or not send.enabled:
            click_comment_editor(r)
            Keyboard.type_text(args.prompt)
            time.sleep(0.6)
        r.shot("llm-task-prompt")
        r.controls("task-composer")
        deadline = time.time() + 10
        send = None
        while time.time() < deadline:
            send = r.try_find(name="发送（Ctrl/⌘Enter）", control_type="Button", timeout=2)
            if send is not None and send.enabled:
                break
            time.sleep(0.5)
        if send is None or not send.enabled:
            Keyboard.hotkey("ctrl", "enter")
        else:
            r.invoke_element(send, "发送")
        # 发送后编辑器应清空（发送按钮回到 disabled），否则消息没发出去。
        deadline = time.time() + 8
        cleared = False
        while time.time() < deadline:
            b = r.try_find(name="发送（Ctrl/⌘Enter）", control_type="Button", timeout=1)
            if b is None or not b.enabled:
                cleared = True
                break
            time.sleep(0.5)
        if not cleared:
            raise Fail("send did not clear editor: %r" % read_page_text(r.window)[-200:])
        if not page_has_text(r, args.prompt, timeout=15):
            raise Fail("prompt not visible in task detail after send (mention-only?): %r"
                       % read_page_text(r.window)[-200:])
        return {"prompt": args.prompt, "sent": True}

    maybe("llm-task-send", task_send)

    def turn_running():
        wait_screen_text(r, ["运行中", "生成中"], timeout=60)
        r.shot("llm-turn-running")
        return True

    maybe("llm-turn-running", turn_running)

    def turn_success():
        hit = wait_screen_text(r, [args.expected_answer], timeout=180)
        try:
            click_comment_editor(r)
            Keyboard.hotkey("ctrl", "end")
        except Exception:
            pass
        time.sleep(0.6)
        r.shot("llm-turn-success")
        if hit is None:
            raise Fail("assistant reply %r not seen: %r" % (args.expected_answer, read_page_text(r.window)[:400]))
        return {"answer": args.expected_answer}

    maybe("llm-turn-success", turn_success)

    def session_model():
        info = r.controls("session-header")
        names = [(b.get("name") or "").strip() for b in info.get("buttons", [])]
        # 会话信息入口在会话头部（agent 名/状态/上下文），不是任务成员 chip。
        trigger = None
        for nm in names:
            if "运行中" in nm or "已停止" in nm or "上下文" in nm or "Context" in nm:
                trigger = nm
                break
        if trigger is None:
            for nm in names:
                if args.conversation_agent in nm:
                    trigger = nm
                    break
        if trigger is None:
            raise Fail("session header trigger not found; buttons=%r" % names)
        # 头部是 <button onClick>；优先真实鼠标点，UIA invoke 对复合名可能失效。
        try:
            click_row(r, trigger, timeout=8)
        except Fail:
            click_containing_any(r, trigger, timeout=8)
        hit = wait_screen_text(r, ["实际模型"], timeout=12)
        if hit is None:
            left, top, right, bottom = window_rect(r)
            Mouse.click((left + right) // 2, top + 70)
            time.sleep(1.0)
            hit = wait_screen_text(r, ["实际模型"], timeout=12)
        r.shot("llm-session-model")
        if hit is None:
            raise Fail("session info sheet not opened (clicked=%r): %r"
                       % (trigger, read_page_text(r.window)[:200]))
        return {"opened": True, "clicked": trigger, "expectedModel": args.ds_model}

    maybe("llm-session-model", session_model)


def load_secrets_file(path):
    """读取 0600 KEY=VALUE 到 dict，读后即删（用完即弃）；不打印任何值。"""
    secrets = {}
    if not path:
        return secrets
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            secrets[k.strip()] = v.strip()
    try:
        os.remove(path)
    except OSError:
        pass
    return secrets


def text_artifacts(out):
    """门禁只覆盖文本产物；PNG 是二进制，不适用（见 README）。"""
    names = []
    for p in sorted(Path(out).iterdir()):
        if p.is_file() and (p.suffix in (".jsonl", ".json", ".log") or p.name.endswith(".log")):
            names.append(p)
    return names


def secret_gate(out, secrets):
    values = [v for v in secrets.values() if v]
    hits = []
    for p in text_artifacts(out):
        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        for v in values:
            if v and v in text:
                hits.append({"file": p.name, "len": len(v)})
    return {"scope": [p.name for p in text_artifacts(out)], "values": len(values),
            "hits": len(hits), "detail": hits}


def parse_json_arg(value):
    if not value:
        return None
    try:
        return json.loads(value)
    except Exception:
        return {"raw": value}


def write_provenance(r, args, gate):
    build_commit = args.app_build_commit
    if not build_commit and r.build_id and "-" in r.build_id:
        build_commit = r.build_id.rsplit("-", 1)[-1]
    steps = []
    for sid, result in r.steps.items():
        meta = r.step_meta.get(sid, {})
        steps.append({"id": sid, "result": result, "at": meta.get("at")})
    prov = {
        "producedByTaskId": args.produced_by_task_id,
        "producedBySessionId": args.produced_by_session_id,
        "producedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "integrationHead": args.integration_head,
        "handoffManifest": {"path": args.handoff_manifest, "loginAccount": args.account,
                            "envProcessId": args.env_process_id},
        "environment": {"startedByTaskId": args.env_started_by_task_id,
                        "startCommand": args.env_start_command,
                        "serverUrl": args.server_url,
                        "webappUrl": args.webapp_url,
                        "daemonUrl": args.daemon_url,
                        "databaseName": args.database_name},
        "appBuildId": r.build_id,
        "appBuildCommit": build_commit,
        "appBuildCommitIsAncestorOfHead": args.app_build_commit_is_ancestor_of_head,
        "winopsVersion": args.winops_version,
        "buildIdSelfCheck": {"headRaw": args.build_id_self_head_raw,
                             "readBack": args.build_id_readback},
        "scheduledTaskActionRaw": args.scheduled_task_action_raw,
        "harnessSha256": args.harness_sha256,
        "toolchain": {"vpk": {"path": args.vpk_path, "version": args.vpk_version,
                               "sha256": args.vpk_sha256}},
        "startState": {"deployment": args.start_deployment,
                       "oldServerUrl": args.start_old_server_url,
                       "resetAt": args.start_reset_at},
        "preflight": parse_json_arg(args.preflight_json),
        "cleanup": parse_json_arg(args.cleanup_json),
        "steps": steps,
        "secretGate": gate,
    }
    (Path(r.out) / "provenance.json").write_text(
        json.dumps(prov, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return prov


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", choices=["dump", "t4", "t5", "all", "llm", "size"], default="dump")
    ap.add_argument("--out", required=True)
    ap.add_argument("--title-re", default="艺爪编程T4GUI")
    ap.add_argument("--build-id", default=None)
    ap.add_argument("--app-exe", default=None)
    ap.add_argument("--deployment", default="t4gui")
    # HKCU Run 值名是内部 ASCII 标识，不随产品显示名改。
    ap.add_argument("--run-entry", default="BeeCodeAI t4gui")
    ap.add_argument("--server-url", default=None)
    ap.add_argument("--account", default=None)
    ap.add_argument("--password", default=None)
    ap.add_argument("--config-code", default=None)
    ap.add_argument("--pdf-mode", choices=["harness", "entry"], default=None)
    # llm phase
    ap.add_argument("--only", default=None)
    ap.add_argument("--secrets-file", default=None)
    ap.add_argument("--ds-model", default=None)
    ap.add_argument("--nonexistent-model", default=None)
    ap.add_argument("--openai-url", default=None)
    ap.add_argument("--anthropic-url", default=None)
    ap.add_argument("--conversation-agent", default="验收执行者")
    ap.add_argument("--prompt", default=None)
    ap.add_argument("--expected-answer", default=None)
    ap.add_argument("--produced-by-task-id", default=None)
    ap.add_argument("--produced-by-session-id", default=None)
    ap.add_argument("--integration-head", default=None)
    ap.add_argument("--winops-version", default=None)
    ap.add_argument("--handoff-manifest", default=None)
    ap.add_argument("--env-process-id", default=None)
    ap.add_argument("--env-started-by-task-id", default=None)
    ap.add_argument("--env-start-command", default=None)
    ap.add_argument("--build-id-self-head-raw", default=None)
    ap.add_argument("--build-id-readback", default=None)
    ap.add_argument("--scheduled-task-action-raw", default=None)
    ap.add_argument("--harness-sha256", default=None)
    ap.add_argument("--vpk-path", default=None)
    ap.add_argument("--vpk-version", default=None)
    ap.add_argument("--vpk-sha256", default=None)
    ap.add_argument("--provider-name", default=None)
    ap.add_argument("--app-build-commit", default=None)
    ap.add_argument("--app-build-commit-is-ancestor-of-head", default=None)
    ap.add_argument("--webapp-url", default=None)
    ap.add_argument("--daemon-url", default=None)
    ap.add_argument("--database-name", default=None)
    ap.add_argument("--start-deployment", default=None)
    ap.add_argument("--start-old-server-url", default=None)
    ap.add_argument("--start-reset-at", default=None)
    ap.add_argument("--preflight-json", default=None)
    ap.add_argument("--cleanup-json", default=None)
    args = ap.parse_args(argv)

    secrets = load_secrets_file(args.secrets_file)
    if not args.password:
        args.password = (secrets.get("BEECODEAI_PASSWORD") or os.environ.get("BEECODEAI_PASSWORD"))
    args.api_key = (secrets.get("WINOP_PROVIDER_API_KEY") or os.environ.get("WINOP_PROVIDER_API_KEY")
                    or os.environ.get("dskey"))
    # run.cmd 用 for /f 直接设的是 env 原名（dskey/dsurl_*/dsmodel）；两条通道都认。
    if not args.ds_model:
        args.ds_model = (secrets.get("dsmodel") or os.environ.get("WINOP_DS_MODEL")
                         or os.environ.get("dsmodel"))
    if not args.openai_url:
        args.openai_url = (secrets.get("dsurl_openai") or os.environ.get("WINOP_OPENAI_URL")
                           or os.environ.get("dsurl_openai"))
    if not args.anthropic_url:
        args.anthropic_url = (secrets.get("dsurl_anthropic") or os.environ.get("WINOP_ANTHROPIC_URL")
                              or os.environ.get("dsurl_anthropic"))
    if args.ds_model and not args.nonexistent_model:
        args.nonexistent_model = args.ds_model + "-nonexistent-check"
    # provenance/交接元数据可来自 env（run.cmd 无需把它们塞进 argv）。
    for attr, env in (
        ("produced_by_task_id", "WINOP_PRODUCED_BY_TASK_ID"),
        ("produced_by_session_id", "WINOP_PRODUCED_BY_SESSION_ID"),
        ("integration_head", "WINOP_INTEGRATION_HEAD"),
        ("winops_version", "WINOP_VERSION"),
        ("handoff_manifest", "WINOP_HANDOFF_MANIFEST"),
        ("env_process_id", "WINOP_ENV_PROCESS_ID"),
        ("env_started_by_task_id", "WINOP_ENV_STARTED_BY_TASK_ID"),
        ("env_start_command", "WINOP_ENV_START_COMMAND"),
        ("build_id_self_head_raw", "WINOP_BUILD_ID_HEAD_RAW"),
        ("build_id_readback", "WINOP_BUILD_ID_READBACK"),
        ("scheduled_task_action_raw", "WINOP_SCHEDULED_TASK_ACTION_RAW"),
        ("harness_sha256", "WINOP_HARNESS_SHA256"),
        ("vpk_path", "WINOP_VPK_PATH"),
        ("vpk_version", "WINOP_VPK_VERSION"),
        ("vpk_sha256", "WINOP_VPK_SHA256"),
        ("provider_name", "WINOP_PROVIDER_NAME"),
        ("app_build_commit", "WINOP_APP_BUILD_COMMIT"),
        ("app_build_commit_is_ancestor_of_head", "WINOP_APP_BUILD_COMMIT_IS_ANCESTOR"),
        ("webapp_url", "WINOP_WEBAPP_URL"),
        ("daemon_url", "WINOP_DAEMON_URL"),
        ("database_name", "WINOP_DATABASE_NAME"),
        ("start_deployment", "WINOP_START_DEPLOYMENT"),
        ("start_old_server_url", "WINOP_START_OLD_SERVER_URL"),
        ("start_reset_at", "WINOP_START_RESET_AT"),
        ("preflight_json", "WINOP_PREFLIGHT_JSON"),
        ("cleanup_json", "WINOP_CLEANUP_JSON"),
    ):
        if getattr(args, attr) is None:
            setattr(args, attr, os.environ.get(env))

    if not args.provider_name:
        # 默认名在重复校准轮里会与上次残留重名（创建按钮 disabled）；加时间片保证唯一。
        args.provider_name = "%s-%s" % (LLM_PROVIDER_NAME, time.strftime("%m%d%H%M"))
    if args.phase in ("t5", "all") and not args.pdf_mode:
        print("--pdf-mode harness|entry is required for --phase t5/all", file=sys.stderr)
        return 2
    if is_locked():
        print("desktop locked; cannot run", file=sys.stderr)
        return 2
    hold_awake(display=True)
    r = Runner(args.out, title_re=args.title_re, build_id=args.build_id, app_exe=args.app_exe)
    if args.phase == "dump":
        r.dump()
        return 0

    phases = ["t4", "t5"] if args.phase == "all" else [args.phase]
    try:
        if "t4" in phases:
            run_t4(r, args)
        if "size" in phases:
            run_size(r, args)
        if "t5" in phases:
            run_t5(r, args)
        if "llm" in phases:
            if not args.prompt:
                a = random.randrange(1000, 9999)
                b = random.randrange(1000, 9999)
                args.expected_answer = str(a * b)
                args.prompt = "请只输出 %d×%d 的乘积数字，不要任何其他文字。" % (a, b)
            run_llm(r, args)
    except Exception as ex:
        r.record("fatal", "fail", detail="%s: %s" % (type(ex).__name__, ex))

    report = {"buildId": r.build_id, "titleRe": args.title_re, "out": str(r.out),
              "serverUrl": args.server_url, "pdfMode": args.pdf_mode, "phases": {}}
    overall = "pass"
    for ph in phases:
        result, rows = aggregate(r, ph, load_specs(ph), pdf_mode=args.pdf_mode)
        report["phases"][ph] = {"result": result, "steps": rows}
        if result != "pass":
            overall = "fail"

    if "llm" in phases or "size" in phases:
        gate_values = {}
        if "llm" in phases:
            # 只把真正的 secret 放进门禁；dsmodel/dsurl_* 是界面会显示的普通值，扫到不算泄漏。
            if args.api_key:
                gate_values["WINOP_PROVIDER_API_KEY"] = args.api_key
            if args.password:
                gate_values["BEECODEAI_PASSWORD"] = args.password
            if secrets.get("dskey"):
                gate_values["dskey"] = secrets["dskey"]
        gate = secret_gate(r.out, gate_values)
        gate["exitCode"] = 0 if gate["hits"] == 0 else 1
        if gate["hits"] > 0:
            overall = "fail"
        report["provenance"] = write_provenance(r, args, gate)
        if "llm" in phases:
            report["secretGate"] = gate

    report["result"] = overall
    report["exitCode"] = 0 if overall == "pass" else 1
    (r.out / "run.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary = {ph: [{"id": s["id"], "result": s["result"]} for s in report["phases"][ph]["steps"]] for ph in phases}
    print("[run.json] result=%s %s" % (overall, json.dumps(summary, ensure_ascii=False)), flush=True)
    print("WINOP acceptance " + ("OK" if overall == "pass" else "FAILED"), flush=True)
    return 0 if overall == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
