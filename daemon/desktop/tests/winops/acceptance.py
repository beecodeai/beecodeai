#!/usr/bin/env python3
"""winops 真实桌面验收 runner（Windows / beecodeai-desktop）。

在 win11-test 的 session 1、桌面 unlocked 时经计划任务 /IT 运行：
  python acceptance.py --phase t4 --out <dir> --app-exe "%LOCALAPPDATA%\\BeeCodeAI-t4gui\\beecodeai-desktop.exe" \
      --server-url http://127.0.0.1:<port> --email ... --password ... --config-code ...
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


def image_mad(a, b):
    """两张截图的平均绝对差（缩到 64x64），用于判断 UI 是否切成打印预览。"""
    try:
        a = a.convert("L").resize((64, 64))
        b = b.convert("L").resize((64, 64))
        pa, pb = list(a.getdata()), list(b.getdata())
        return round(sum(abs(x - y) for x, y in zip(pa, pb)) / max(len(pa), 1), 2)
    except Exception:
        return None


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


def all_windows():
    try:
        import win32gui
    except Exception:
        return []
    res = []

    def cb(hwnd, _):
        try:
            res.append({"hwnd": hwnd, "title": win32gui.GetWindowText(hwnd),
                        "cls": win32gui.GetClassName(hwnd), "visible": bool(win32gui.IsWindowVisible(hwnd))})
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return res


def child_windows(hwnd):
    if not hwnd:
        return []
    try:
        import win32gui
    except Exception:
        return []
    res = []

    def cb(h, _):
        res.append(h)
        return True

    try:
        win32gui.EnumChildWindows(hwnd, cb, None)
    except Exception:
        pass
    return res


def newest_pdf(dirs, since, timeout=120):
    deadline = time.time() + timeout
    while True:
        best = None
        for d in dirs:
            try:
                if not d.exists():
                    continue
                for f in d.rglob("*.pdf"):
                    try:
                        if f.stat().st_mtime < since:
                            continue
                    except Exception:
                        continue
                    if best is None or f.stat().st_mtime > best.stat().st_mtime:
                        best = f
            except Exception:
                pass
        if best is not None:
            return best
        if time.time() >= deadline:
            return None
        time.sleep(1)


def host_of(url):
    try:
        return urlparse(url or "").hostname or ""
    except Exception:
        return ""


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
        self.app_pid = None

    def log(self, **kw):
        kw["ts"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        with self.actions_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(kw, ensure_ascii=False) + "\n")
        print("[action]", json.dumps(kw, ensure_ascii=False), flush=True)

    def record(self, step, result, **detail):
        self.steps[step] = result
        self.log(step=step, action="result", result=result, **detail)

    def connect(self, timeout=30):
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
            for t in ("连接", "登录艺爪编程", "服务器地址", "邮箱", "本机"):
                if self.try_find(name=t, timeout=1) is not None:
                    return t
            time.sleep(1)
        raise Fail("app not ready (no content control found)")

    def shot(self, name, win=None):
        self._shot_n += 1
        p = self.out / ("%02d-%s.png" % (self._shot_n, name))
        target = win or self.window
        if win is None:
            try:
                self.window.activate()
            except Exception:
                pass
            time.sleep(0.25)
        img = target.screenshot()
        stat = validate_image(img)
        img.save(str(p))
        self.log(step=name, action="screenshot", result="pass" if stat["ok"] else "fail",
                 detail={"file": p.name, **stat})
        if not stat["ok"]:
            raise Fail("screenshot %s empty/near-solid: %s" % (name, stat))
        return str(p)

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

    def set_text(self, edit, text, name="edit", secret=False):
        self.shot("before-input-%s" % name)
        edit.set_text(text)
        try:
            val = edit.value()
        except Exception:
            val = None
        self.shot("after-input-%s" % name)
        if secret:
            ok = val is None or len(str(val)) > 0
        else:
            ok = val is None or text in str(val)
        self.log(step="input-%s" % name, action="set_text", value=val, result="pass" if ok else "fail")
        if not ok:
            raise Fail("set_text %s: value=%r" % (name, val))
        return val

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


def aggregate(r, phase, specs):
    rows = []
    for s in specs:
        sid = s["id"]
        required = s.get("required", not s.get("optional", False))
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
    if args.email and args.password:
        e0 = r.try_find(control_type="Edit", found_index=0, timeout=8)
        e1 = r.try_find(control_type="Edit", found_index=1, timeout=8)
        if e0 is None or e1 is None:
            raise Fail("login inputs not found")
        r.set_text(e0, args.email, "email")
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


def run_t4(r, args):
    r.connect()
    r.wait_ready()
    step(r, "t4-login", lambda: ensure_login(r, args), optional=True)
    step(r, "t4-nav-任务", lambda: r.invoke("任务", expect=None, timeout=20), optional=True)
    step(r, "t4-nav-我的", lambda: r.invoke("我的", expect=None, timeout=20), optional=True)

    def control_panel():
        r.invoke("本机", expect=None, timeout=20)
        state = r.wait_any_text(["需要配置", "运行中", "已停止", "未安装", "已连接"], timeout=60)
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
        edit = r.find(control_type="Edit", found_index=0, timeout=8)
        r.set_text(edit, args.config_code, "config-code")
        r.invoke("保存并重启", expect=None, timeout=200)
        found = r.wait_any_text(["运行中", "已停止"], timeout=180)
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
        marker = (r.app_exe.parent if r.app_exe else
                  Path(os.environ.get("LOCALAPPDATA", "")) / ("BeeCodeAI-%s" % args.deployment)) / ".quit"
        r.invoke("彻底退出", expect=None, timeout=30)
        time.sleep(1)
        for label in ("确定退出", "确认退出"):
            b = r.try_find(name=label, control_type="Button", timeout=4)
            if b is not None and b.enabled:
                r.invoke_element(b, "确定退出")
                break
        deadline = time.time() + 25
        while time.time() < deadline and pid_alive(pid):
            time.sleep(1)
        time.sleep(1)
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
                  "desktopShot": desktop_shot.name,
                  "pidAlive": pid_alive(pid), "hkcuRun": run_entry_exists(args.run_entry)}
        if not detail["marker"] or detail["pidAlive"]:
            raise Fail("quit incomplete: %s" % detail)
        return detail

    step(r, "t4-quit", quit_app)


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
    deadline = time.time() + timeout
    while time.time() < deadline:
        for ct in ("Button", "ListItem", "Hyperlink"):
            for i in range(80):
                e = r.try_find(control_type=ct, found_index=i, timeout=1)
                if e is None:
                    break
                if text in (e.text or ""):
                    r.invoke_element(e, text)
                    return True
        time.sleep(1)
    raise Fail("no control containing %r" % text)


def external_browser(r, args):
    """系统浏览器：内置模型 tab -> 登录/切换 CodeBuddy -> 国内站 -> 系统 Edge。"""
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
    before = {w["hwnd"] for w in all_windows()}
    click_containing_any(r, "国内站"); time.sleep(6)
    r.shot("t5-browser-after")
    new = [w for w in all_windows() if w["hwnd"] not in before]
    browser = [w for w in new
               if any(k in ((w.get("cls") or "") + " " + (w.get("title") or "")).lower()
                      for k in ("chrome", "edge", "msedge", "firefox"))]
    detail = {"newWindows": new, "browser": browser}
    if not browser:
        raise Fail("no system browser window after 国内站: %s" % detail)
    return detail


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

    def export_pdf():
        ensure_detail(r)
        r.find(name="t5-export", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(4)
        r.shot("t5-export-preview")
        preview_img = r.window.screenshot()
        main_hwnd = r.window.handle
        before_all = {w["hwnd"] for w in all_windows()}
        before_child = set(child_windows(main_hwnd))
        more = r.find_button_containing("更多操作", timeout=10)
        r.invoke_element(more, "更多操作")
        time.sleep(1.5)
        r.shot("t5-export-popover")
        export_btn = r.find_button_containing("导出", timeout=8)
        export_started = time.time()
        r.invoke_element(export_btn, "导出 PDF")
        home = Path(os.environ.get("USERPROFILE", ""))
        pdf = newest_pdf([home / "Downloads", home / "Desktop", r.out], since=export_started, timeout=120)
        mad = image_mad(preview_img, r.window.screenshot())
        r.shot("t5-export-print")
        detail = {"uiMad": mad, "pdf": str(pdf) if pdf else None,
                  "pdfSize": pdf.stat().st_size if pdf else None}
        if pdf is None or pdf.stat().st_size == 0:
            raise Fail("export PDF did not produce a local PDF file: %s" % detail)
        preview_close = r.try_find(name="关闭预览", control_type="Button", timeout=4)
        if preview_close is not None:
            try:
                r.invoke_element(preview_close, "关闭预览")
            except Exception:
                pass
        return detail

    step(r, "t5-export-pdf", export_pdf)

    def external_embedded():
        try:
            ensure_detail(r)
        except Exception as ex:
            r.log(step="t5-ensure-detail", action="note", result="pass", detail=str(ex)[:150])
        host = host_of(args.server_url) or "127.0.0.1"
        r.find(name="t5-link", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(2)
        sheet = r.try_find(name="访问网页", control_type="Button", timeout=4) or r.find_button_containing("访问网页", timeout=6)
        r.invoke_element(sheet, "访问网页")
        link_win = None
        deadline = time.time() + 15
        while time.time() < deadline and link_win is None:
            for x in Desktop().windows():
                try:
                    if host in (x.title() or ""):
                        link_win = x
                        break
                except Exception:
                    pass
            time.sleep(1)
        win32 = [w for w in windows_by_pid(r.app_pid) if host in (w.get("title") or "")]
        if link_win is None:
            raise Fail("no embedded link window with host %r (win32=%s)" % (host, win32))
        r.shot("t5-link-window", win=link_win)
        return {"host": host, "title": link_win.title(), "win32": win32}

    step(r, "t5-external-embedded", external_embedded)

    step(r, "t5-external-browser", lambda: external_browser(r, args))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", choices=["dump", "t4", "t5", "all"], default="dump")
    ap.add_argument("--out", required=True)
    ap.add_argument("--title-re", default="BeeCodeAI t4gui")
    ap.add_argument("--build-id", default=None)
    ap.add_argument("--app-exe", default=None)
    ap.add_argument("--deployment", default="t4gui")
    ap.add_argument("--run-entry", default="BeeCodeAI t4gui")
    ap.add_argument("--server-url", default=None)
    ap.add_argument("--email", default=None)
    ap.add_argument("--password", default=None)
    ap.add_argument("--config-code", default=None)
    args = ap.parse_args(argv)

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
        if "t5" in phases:
            run_t5(r, args)
    except Exception as ex:
        r.record("fatal", "fail", detail="%s: %s" % (type(ex).__name__, ex))

    report = {"buildId": r.build_id, "titleRe": args.title_re, "out": str(r.out),
              "serverUrl": args.server_url, "phases": {}}
    overall = "pass"
    for ph in phases:
        result, rows = aggregate(r, ph, load_specs(ph))
        report["phases"][ph] = {"result": result, "steps": rows}
        if result != "pass":
            overall = "fail"
    report["result"] = overall
    report["exitCode"] = 0 if overall == "pass" else 1
    (r.out / "run.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary = {ph: [{"id": s["id"], "result": s["result"]} for s in report["phases"][ph]["steps"]] for ph in phases}
    print("[run.json] result=%s %s" % (overall, json.dumps(summary, ensure_ascii=False)), flush=True)
    print("WINOP acceptance " + ("OK" if overall == "pass" else "FAILED"), flush=True)
    return 0 if overall == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
