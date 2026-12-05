"""元素树：按 displayId 走 vtree.jar 取（物理屏 display 0、虚拟屏用控制面返回的 id），
Android 12 及更低版本产品不建虚拟屏，物理屏仍用 uiautomator dump 当前前台窗口。

App 身份直接跑 /system/bin/uiautomator 会失败（需要 shell 权限），所以走 adb。
"""

import os
import re
import subprocess
import xml.etree.ElementTree as ET

BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")

ADB = "adb"
REMOTE_PATH = "/data/local/tmp/vision-tree.xml"
VTREE_JAR_NAME = "vtree.jar"
VTREE_TEST_CLASS = "com.beecodeai.vision.DisplayDump"
PHYSICAL_DISPLAY_ID = 0
# --physical 不走控制面，没有 App 给的 workDir；用手机上固定的可写目录。
PHYSICAL_WORK_DIR = "/data/local/tmp"
# 本产品的虚拟屏最低 Android 13（见 ScreenController）；更低版本不建虚拟屏，active window 就是物理屏。
VIRTUAL_DISPLAY_MIN_SDK = 33


def _scratch_dir():
    for candidate in (os.environ.get("VISION_TMPDIR"), os.environ.get("TMPDIR"), os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "tmp")):
        if not candidate:
            continue
        try:
            os.makedirs(candidate, exist_ok=True)
        except OSError:
            continue
        if os.access(candidate, os.W_OK):
            return os.path.abspath(candidate)
    return None


def adb_env():
    env = dict(os.environ)
    scratch = _scratch_dir()
    if scratch:
        env.setdefault("TMPDIR", scratch)
        env.setdefault("HOME", scratch)
    return env


def _bounds(value):
    match = BOUNDS.match(value or "")
    if not match:
        return None
    return [int(v) for v in match.groups()]


def _run(args):
    return subprocess.run(
        [ADB] + args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        env=adb_env(),
    )


def _decode(payload):
    return payload.decode("utf-8", "replace")


def _require_serial():
    if not os.environ.get("ANDROID_SERIAL"):
        raise RuntimeError("设备控制未连接：App 还没有可用的 adb 目标（先请用户在本机页开启设备控制）")


def _nodes(xml):
    tree = ET.fromstring(xml)

    nodes = []
    for element in tree.iter("node"):
        text = element.get("text", "")
        desc = element.get("content-desc", "")
        clickable = element.get("clickable") == "true"
        scrollable = element.get("scrollable") == "true"
        if not (text or desc or clickable or scrollable):
            continue
        box = _bounds(element.get("bounds"))
        if not box:
            continue
        nodes.append({
            "text": text,
            "desc": desc,
            "cls": element.get("class", ""),
            "bounds": box,
            "clickable": clickable,
            "scrollable": scrollable,
        })
    nodes.sort(key=lambda n: (n["bounds"][1], n["bounds"][0]))
    return nodes


def _sdk_int():
    result = _run(["shell", "getprop", "ro.build.version.sdk"])
    value = _decode(result.stdout).strip()
    if result.returncode != 0 or not value.isdigit():
        raise RuntimeError("读取系统版本失败：%s" % (_decode(result.stderr).strip() or value or "getprop 没有返回"))
    return int(value)


def dump():
    """物理屏：Android 13+ 按 displayId 0 取，更低版本用 uiautomator dump 当前前台窗口。

    uiautomator dump 取的是 accessibility 的 active window：13+ 的虚拟屏会把它拿走，
    返回虚拟屏的树；更低版本产品不建虚拟屏，active window 就是物理屏。
    """
    _require_serial()
    if _sdk_int() >= VIRTUAL_DISPLAY_MIN_SDK:
        return dump_display(PHYSICAL_DISPLAY_ID, PHYSICAL_WORK_DIR)
    result = _run(["shell", "uiautomator", "dump", "--compressed", REMOTE_PATH])
    output = _decode(result.stdout + result.stderr)
    if "null root" in output:
        raise PermissionError("screen locked or no foreground window")
    if result.returncode != 0:
        raise RuntimeError(output.strip() or "uiautomator dump 失败")
    result = _run(["exec-out", "cat", REMOTE_PATH])
    if result.returncode != 0:
        raise RuntimeError("读取元素树失败")
    _run(["shell", "rm", "-f", REMOTE_PATH])
    return _nodes(result.stdout)


def _vtree_jar():
    """vtree.jar 装在运行时前缀的 usr/share/vision/（见 deploy/android-runtime/README.md）。"""
    prefix = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(prefix, "share", "vision", VTREE_JAR_NAME)


def dump_display(display_id, work_dir):
    """把 vtree.jar 推到手机上可写的目录，按 displayId 取窗口树。

    虚拟屏用 App 返回的 workDir，物理屏用 PHYSICAL_WORK_DIR；目标屏没有可读窗口时报错。
    """
    _require_serial()
    jar = _vtree_jar()
    if not os.path.isfile(jar):
        raise RuntimeError("当前系统不支持元素树：缺少 %s（截图仍可用）" % jar)
    directory = (work_dir or "").rstrip("/")
    if not directory:
        raise RuntimeError("控制面没有返回 workDir")
    remote_jar = "%s/%s" % (directory, VTREE_JAR_NAME)
    remote_out = "%s/vtree-%s.xml" % (directory, display_id)
    pushed = _run(["push", jar, remote_jar])
    if pushed.returncode != 0:
        raise RuntimeError(_decode(pushed.stderr).strip() or "推送 vtree.jar 失败")
    result = _run([
        "shell", "uiautomator", "runtest", remote_jar,
        "-c", VTREE_TEST_CLASS,
        "-e", "displayId", str(display_id),
        "-e", "out", remote_out,
    ])
    output = _decode(result.stdout + result.stderr)
    if "VTREE_NO_WINDOWS=" in output:
        raise RuntimeError("目标屏幕没有可读取的窗口（熄屏、锁屏或还没有打开应用）")
    if result.returncode == 127 or "not found" in output.lower():
        raise RuntimeError("当前系统不支持元素树：系统没有 uiautomator（截图仍可用）")
    if result.returncode != 0:
        raise RuntimeError(output.strip() or "uiautomator runtest 失败")
    result = _run(["exec-out", "cat", remote_out])
    if result.returncode != 0 or not result.stdout:
        raise RuntimeError("当前系统不支持元素树：%s" % (output.strip() or "没有拿到元素树"))
    _run(["shell", "rm", "-f", remote_out])
    return _nodes(result.stdout)
