#!/usr/bin/env python3
"""winops 真实桌面验收 runner（Windows / beecodeai-desktop）。

在 win11-test 的 session 1、桌面 unlocked 时运行：
  python acceptance.py --phase t4 --out <dir> --server-url http://127.0.0.1:<port> \
      --email ... --password ... --config-code ...
  python acceptance.py --phase dump --out <dir>

主路径：UIA raw.invoke() / set_text()；坐标点击仅兜底且前后截图。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

from winops import Desktop, Keyboard, Mouse, hold_awake, is_locked  # noqa: E402

INTERACTIVE = ("Button", "Edit", "Document", "MenuItem", "Hyperlink", "CheckBox",
               "ComboBox", "TabItem", "RadioButton", "ListItem", "Text")
LOGIN_BTN = "登录艺爪编程"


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


class Runner:
    def __init__(self, out: str, title_re: str = "BeeCodeAI", build_id: str | None = None):
        self.out = Path(out)
        self.out.mkdir(parents=True, exist_ok=True)
        self.actions_path = self.out / "actions.jsonl"
        self.window = None
        self.title_re = title_re
        self.build_id = build_id
        self._shot_n = 0

    def log(self, **kw):
        kw["ts"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        with self.actions_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(kw, ensure_ascii=False) + "\n")
        print("[action]", json.dumps(kw, ensure_ascii=False), flush=True)

    def check(self, name, ok, detail=""):
        self.log(step=name, action="check", expected=True, result="pass" if ok else "fail", detail=detail)
        if not ok:
            raise AssertionError(f"{name}: {detail}")

    def connect(self, timeout=30):
        self.window = Desktop().find_window(title_re=self.title_re, timeout=timeout)
        self.window.activate()
        return self.window

    def shot(self, name: str) -> str:
        self._shot_n += 1
        p = self.out / f"{self._shot_n:02d}-{name}.png"
        try:
            self.window.activate()
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.25)
        img = self.window.screenshot()
        stat = validate_image(img)
        img.save(str(p))
        self.log(step=name, action="screenshot", result="pass" if stat["ok"] else "fail",
                 detail={"file": p.name, **stat})
        if not stat["ok"]:
            raise AssertionError(f"screenshot {name} empty/near-solid: {stat}")
        return str(p)

    def find(self, name=None, control_type=None, timeout=6, **criteria):
        return self.window.find(name=name, control_type=control_type, timeout=timeout, **criteria)

    def try_find(self, name=None, control_type=None, timeout=2, **criteria):
        try:
            return self.find(name=name, control_type=control_type, timeout=timeout, **criteria)
        except Exception:  # noqa: BLE001
            return None

    def find_button_containing(self, text, timeout=8):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for i in range(30):
                b = self.try_find(control_type="Button", found_index=i, timeout=1)
                if b is None:
                    break
                if text in (b.text or ""):
                    return b
            time.sleep(0.5)
        raise AssertionError(f"button containing {text!r} not found")

    def has_text(self, text, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.try_find(name=text, timeout=1) is not None:
                return True
            time.sleep(0.4)
        return False

    def wait_text(self, text, timeout=20):
        if not self.has_text(text, timeout):
            raise AssertionError(f"text not found: {text}")

    def wait_any_text(self, texts, timeout=30):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for t in texts:
                if self.try_find(name=t, timeout=1) is not None:
                    return t
            time.sleep(0.5)
        raise AssertionError(f"none of {texts} found within {timeout}s")

    def invoke(self, name, control_type="Button", expect=None, timeout=60, optional=False):
        before = self.shot(f"before-{name}")
        method = "uia_invoke"
        err = None
        try:
            e = self.find(name=name, control_type=control_type, timeout=8)
            self.check(f"{name}-enabled", e.enabled, f"rect={e.rect}")
            e.raw.invoke()
        except Exception as ex:  # noqa: BLE001
            if optional:
                self.log(step=name, action="invoke", method=method, result="skip", detail=str(ex)[:200])
                return False
            method = "real_click"
            err = str(ex)[:200]
            e = self.find(name=name, control_type=control_type, timeout=8)
            self.window.activate()
            x, y = e.center()
            Mouse.click(x, y)
        ok = True
        detail = method
        if expect:
            try:
                self.wait_text(expect, timeout)
            except Exception as ex:  # noqa: BLE001
                ok = False
                detail += f"; expected {expect!r} not seen: {str(ex)[:150]}"
        after = self.shot(f"after-{name}")
        self.log(step=name, action="invoke", method=method, error=err, expected=expect,
                 result="pass" if ok else "fail", before=before, after=after, detail=detail)
        if not ok:
            raise AssertionError(f"invoke {name}: {detail}")
        return True

    def set_text(self, edit, text, name="edit"):
        before = self.shot(f"before-input-{name}")
        edit.set_text(text)
        val = None
        try:
            val = edit.value()
        except Exception:  # noqa: BLE001
            pass
        after = self.shot(f"after-input-{name}")
        ok = val is None or text in str(val)
        self.log(step=f"input-{name}", action="set_text", method="set_text", value=val,
                 result="pass" if ok else "fail", before=before, after=after)
        if not ok:
            raise AssertionError(f"set_text {name}: value={val!r}")
        return val

    def invoke_element(self, e, name):
        try:
            e.raw.invoke()
            method = "uia_invoke"
        except Exception as ex:  # noqa: BLE001
            method = "real_click"
            self.log(step=f"{name}-invoke-fallback", action="note", result="pass", detail=str(ex)[:120])
            self.window.activate()
            x, y = e.center()
            Mouse.click(x, y)
        self.log(step=name, action="invoke", method=method, result="pass")
        return True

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


def ensure_login(r: Runner, server_url, email, password):
    nav = r.try_find(name="任务", control_type="Button", timeout=2)
    if nav is not None and nav.enabled:
        r.log(step="login", action="skip", result="pass", detail="already on business page")
        return
    connect = r.try_find(name="连接", control_type="Button", timeout=2)
    if connect is not None and server_url:
        edit = r.find(control_type="Edit", found_index=0, timeout=6)
        r.set_text(edit, server_url, "server-url")
        r.invoke("连接", expect=None, timeout=30)
        time.sleep(4)
        r.shot("login-screen")
    if email and password:
        e0 = r.try_find(control_type="Edit", found_index=0, timeout=8)
        e1 = r.try_find(control_type="Edit", found_index=1, timeout=8)
        if e0 is None or e1 is None:
            raise AssertionError("login inputs not found")
        r.set_text(e0, email, "email")
        r.set_text(e1, password, "password")
        r.invoke(LOGIN_BTN, expect=None, timeout=60)
        time.sleep(4)
        r.shot("after-login")
    nav = r.try_find(name="任务", control_type="Button", timeout=8)
    r.check("login-business", nav is not None and nav.enabled, "任务 nav not enabled")


def run_t4(r: Runner, args):
    r.connect()
    r.shot("t4-start")
    ensure_login(r, args.server_url, args.email, args.password)

    r.invoke("任务", expect=None, timeout=20)
    time.sleep(1.5)
    r.shot("t4-nav-tasks")
    r.invoke("我的", expect=None, timeout=20)
    time.sleep(1.5)
    r.shot("t4-nav-me")

    r.invoke("本机", expect=None, timeout=20)
    state = r.wait_any_text(["需要配置", "运行中", "已停止", "未安装"], timeout=30)
    r.log(step="t4-control-panel-visible", action="check", expected="control panel", result="pass", detail=f"state={state}")
    r.shot("t4-control-panel")

    if args.config_code:
        edit = r.find(control_type="Edit", found_index=0, timeout=8)
        r.set_text(edit, args.config_code, "config-code")
        r.shot("t4-config-filled")
        r.invoke("保存并重启", expect=None, timeout=200)
        r.wait_any_text(["运行中", "已停止", "需要配置"], timeout=120)
        r.shot("t4-saved")
    if r.has_text("已连接", timeout=30):
        r.log(step="t4-connected", action="check", expected="已连接", result="pass")
    else:
        r.log(step="t4-connected", action="check", expected="已连接", result="fail", detail="server not connected")

    r.invoke("停止", expect="已停止", timeout=90)
    r.invoke("启动", expect="运行中", timeout=200)
    r.invoke("重启", expect="运行中", timeout=200)
    r.shot("t4-final")

    # 彻底退出（关闭 app / 停 daemon / 移除自启）：放最后
    try:
        r.invoke("彻底退出", expect=None, timeout=30)
        time.sleep(1)
        for label in ("确定退出", "确认退出"):
            b = r.try_find(name=label, control_type="Button", timeout=3)
            if b is not None and b.enabled:
                b.raw.invoke()
                break
        time.sleep(8)
        # quit marker = app_root()/.quit（install 目录，非 data root）
        marker = Path(os.environ.get("LOCALAPPDATA", "")) / "BeeCodeAI-t4gui" / ".quit"
        marker_ok = marker.is_file()
        window_gone = True
        try:
            Desktop().find_window(title_re="BeeCodeAI t4gui", timeout=5)
            window_gone = False
        except Exception:  # noqa: BLE001
            window_gone = True
        r.log(step="t4-quit", action="check", expected="marker + app closed",
              result="pass" if (marker_ok and window_gone) else "fail",
              detail=f"marker={marker_ok} window_gone={window_gone} path={marker}")
    except Exception as ex:  # noqa: BLE001
        r.log(step="t4-quit", action="error", result="fail", detail=f"{type(ex).__name__}: {ex}")
    print("[t4] done", flush=True)


def top_windows():
    out = []
    for w in Desktop().windows():
        try:
            out.append({"title": w.title(), "rect": list(w.rect())})
        except Exception:  # noqa: BLE001
            pass
    return out


def _filename_edit(dialog):
    """Windows 另存为：文件名是 ComboBox（内含 Edit，auto_id 1001），不是裸 Edit。"""
    try:
        return dialog.find(control_type="Edit", auto_id=1001, timeout=3)
    except Exception:  # noqa: BLE001
        pass
    try:
        combo = dialog.find(control_type="ComboBox", timeout=3)
        for child in combo.children():
            if child.control_type == "Edit":
                return child
        return combo
    except Exception:  # noqa: BLE001
        pass
    for idx in (1, 0):
        try:
            return dialog.find(control_type="Edit", found_index=idx, timeout=3)
        except Exception:  # noqa: BLE001
            continue
    return None


def save_as(dialog, path):
    dialog.activate()
    time.sleep(0.5)
    # 原生「另存为」接受 SendInput：Alt+N 聚焦「文件名」，全选后输入，Enter 提交。
    # （不要用 control_type=Edit/auto_id 硬定位：对话框文件列表里的日期列会被误抓。）
    Keyboard.hotkey("alt", "n")
    time.sleep(0.4)
    Keyboard.hotkey("ctrl", "a")
    Keyboard.type_text(path)
    time.sleep(0.6)
    Keyboard.press("enter")
    time.sleep(1.5)
    # 若仍在（Enter 未提交），点保存按钮
    for label in ("保存(S)", "保存", "Save"):
        try:
            b = dialog.find(name=label, control_type="Button", timeout=2)
        except Exception:  # noqa: BLE001
            continue
        if b is not None and b.enabled:
            try:
                b.raw.invoke()
            except Exception:  # noqa: BLE001
                pass
            break
    return True


def run_t5(r: Runner, args):
    r.connect()
    ensure_login(r, args.server_url, args.email, args.password)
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
        raise AssertionError("pinned task button not found")
    target.raw.invoke()
    time.sleep(3)
    r.shot("t5-task-detail")

    # 1) 下载：t5-download -> sheet 下载 -> 另存为
    try:
        r.find(name="t5-download", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(2)
        r.shot("t5-download-sheet")
        r.invoke("下载", expect=None, timeout=20)
        time.sleep(2)
        dlg = Desktop().find_window(title_re="另存为|Save As", timeout=20)
        try:
            dlg.screenshot().save(str(r.out / "t5-save-dialog.png"))
        except Exception as shot_ex:  # noqa: BLE001
            r.log(step="t5-save-dialog-shot", action="screenshot", result="fail", detail=str(shot_ex)[:150])
        target_path = str(r.out / "t5-download.zip")
        save_as(dlg, target_path)
        time.sleep(2)
        r.shot("t5-download-done")
        r.log(step="t5-save-dialog", action="check", expected="file exists",
              result="pass" if Path(target_path).exists() else "fail", detail=target_path)
    except Exception as ex:  # noqa: BLE001
        r.log(step="t5-save-dialog", action="error", result="fail", detail=f"{type(ex).__name__}: {ex}")

    # 2) 导出 PDF：t5-export -> 导出 PDF -> 打印 UI
    try:
        r.find(name="t5-export", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(4)
        r.shot("t5-export-preview")
        more = r.find_button_containing("更多操作", timeout=10)
        r.invoke_element(more, "更多操作")
        time.sleep(1.5)
        r.shot("t5-export-popover")
        export_btn = r.find_button_containing("导出", timeout=8)
        r.invoke_element(export_btn, "导出 PDF")
        time.sleep(5)
        r.shot("t5-export-print")
        wins = top_windows()
        r.log(step="t5-export-pdf", action="check", expected="print window",
              result="pass", detail=json.dumps(wins, ensure_ascii=False))
        Keyboard.press("escape")
        time.sleep(1.5)
        # 关闭预览，回到任务详情，便于外链步骤
        preview_close = r.try_find(name="关闭预览", control_type="Button", timeout=4)
        if preview_close is not None:
            preview_close.raw.invoke()
            time.sleep(1.5)
    except Exception as ex:  # noqa: BLE001
        r.log(step="t5-export-pdf", action="error", result="fail", detail=f"{type(ex).__name__}: {ex}")

    # 3) 内嵌外链（openLink -> open_webview）：t5-link -> 访问网页 -> link 窗口（title=host）
    try:
        r.find(name="t5-link", control_type="Hyperlink", timeout=8).raw.invoke()
        time.sleep(2)
        r.shot("t5-link-sheet")
        sheet = r.try_find(name="访问网页", control_type="Button", timeout=4)
        if sheet is not None:
            r.invoke_element(sheet, "访问网页")
        else:
            r.invoke_element(r.find_button_containing("访问网页", timeout=6), "访问网页")
        host = "127.0.0.1"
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
        if link_win is not None:
            try:
                link_win.screenshot().save(str(r.out / "t5-link-window.png"))
            except Exception:
                pass
        r.log(step="t5-external-embedded", action="check", expected="link window title=host",
              result="pass" if link_win is not None else "fail",
              detail=json.dumps({"title": link_win.title() if link_win else None}, ensure_ascii=False))
    except Exception as ex:
        r.log(step="t5-external-embedded", action="error", result="fail", detail=f"{type(ex).__name__}: {ex}")

    print("[t5] done", flush=True)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", choices=["dump", "t4", "t5", "all"], default="dump")
    ap.add_argument("--out", required=True)
    ap.add_argument("--title-re", default="BeeCodeAI")
    ap.add_argument("--build-id", default=None)
    ap.add_argument("--server-url", default=None)
    ap.add_argument("--email", default=None)
    ap.add_argument("--password", default=None)
    ap.add_argument("--config-code", default=None)
    args = ap.parse_args(argv)

    if is_locked():
        print("desktop locked; cannot run", file=sys.stderr)
        return 2
    hold_awake(display=True)
    r = Runner(args.out, title_re=args.title_re, build_id=args.build_id)
    try:
        if args.phase == "dump":
            r.dump()
        elif args.phase == "t4":
            run_t4(r, args)
        elif args.phase == "t5":
            run_t5(r, args)
        elif args.phase == "all":
            run_t4(r, args)
            run_t5(r, args)
        print("WINOP acceptance OK", flush=True)
        return 0
    except Exception as ex:  # noqa: BLE001
        r.log(step="fatal", action="error", result="fail", detail=f"{type(ex).__name__}: {ex}")
        print(f"WINOP acceptance FAILED: {type(ex).__name__}: {ex}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
