"""截屏：通过 adb 取 raw（RGBA），再用 Pillow 编码 PNG；虚拟屏走控制面的当前帧。

走 adb 而不是 /system/bin/screencap：运行时以 App 身份执行，系统 screencap 需要
shell/图形权限；现有 android-device-control 技能也是用 adb 截屏，这里保持一致。

raw 格式：16 字节头（width, height, format, colorspace，小端 int32）后接像素。
"""

import os
import struct
import subprocess

from PIL import Image

import control

ADB = "adb"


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


def _ensure_dir(out_path):
    directory = os.path.dirname(os.path.abspath(out_path))
    if directory:
        os.makedirs(directory, exist_ok=True)


def _require_serial():
    if not os.environ.get("ANDROID_SERIAL"):
        raise RuntimeError("设备控制未连接：App 还没有可用的 adb 目标（先请用户在本机页开启设备控制）")


def capture(out_path):
    """物理屏：adb screencap 取 raw 再编码 PNG。"""
    _require_serial()
    _ensure_dir(out_path)
    result = subprocess.run(
        [ADB, "exec-out", "screencap"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        env=adb_env(),
    )
    if result.returncode != 0:
        message = result.stderr.decode("utf-8", "replace").strip() or "adb screencap 失败"
        raise RuntimeError(message)
    payload = result.stdout
    if len(payload) < 16:
        raise RuntimeError("adb screencap 没有返回数据（设备控制是否已开启？）")
    width, height, image_format, _colorspace = struct.unpack("<4i", payload[:16])
    pixels = payload[16:]
    if image_format != 1:
        raise RuntimeError("不支持的 screencap 像素格式: %s" % image_format)
    expected = width * height * 4
    if len(pixels) < expected:
        raise RuntimeError("screencap 像素数据不完整")
    image = Image.frombytes("RGBA", (width, height), pixels[:expected])
    image.convert("RGB").save(out_path, "PNG")
    return out_path, width, height


def capture_accessibility(out_path):
    """物理屏：ADB 不可用时，用 App 的无障碍服务取 PNG。"""
    _ensure_dir(out_path)
    payload = control.accessibility_capture()
    with open(out_path, "wb") as handle:
        handle.write(payload)
    with Image.open(out_path) as image:
        width, height = image.size
    return out_path, width, height


def capture_display(target, out_path):
    """虚拟屏：App 从虚拟屏幕服务取当前帧（PNG），不经过 adb。"""
    _ensure_dir(out_path)
    payload = control.frame(target["holder"])
    with open(out_path, "wb") as handle:
        handle.write(payload)
    with Image.open(out_path) as image:
        width, height = image.size
    return out_path, width, height
