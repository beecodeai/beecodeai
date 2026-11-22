"""元素树：通过 adb 让 shell 侧的 uiautomator dump，再读回 XML 解析成 JSON。

App 身份直接跑 /system/bin/uiautomator 会失败（需要 shell 权限），所以走 adb。
"""

import os
import re
import subprocess
import xml.etree.ElementTree as ET

BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")

ADB = "adb"
REMOTE_PATH = "/data/local/tmp/vision-tree.xml"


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


def dump():
    result = _run(["shell", "uiautomator", "dump", "--compressed", REMOTE_PATH])
    output = (result.stdout + result.stderr).decode("utf-8", "replace")
    if "null root" in output:
        raise PermissionError("screen locked or no foreground window")
    if result.returncode != 0:
        raise RuntimeError(output.strip() or "uiautomator dump 失败")
    result = _run(["exec-out", "cat", REMOTE_PATH])
    if result.returncode != 0:
        raise RuntimeError("读取元素树失败")
    _run(["shell", "rm", "-f", REMOTE_PATH])
    tree = ET.fromstring(result.stdout)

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
