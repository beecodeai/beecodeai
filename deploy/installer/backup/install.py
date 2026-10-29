#!/usr/bin/env python3
"""Install / disable / uninstall the BeeCodeAI enterprise backup engine; init repos.

Usage:
    install.py [--prefix DIR] [--deployment CODE]
               [--enable|--disable|--uninstall|--init-repos]

Every deployment installs its own code prefix, config, password, status dir,
systemd units and restic repository. The enabled marker $STATUS_DIR/enabled.json
is written here and never by the backup commands. Only the Python standard
library is used.
"""
from __future__ import annotations

import argparse
import base64
import glob
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "bin"))
# install.py 必须 root 运行；不让 Python 在源码树写 __pycache__（root 属主）。
sys.dont_write_bytecode = True

from engine.core import (  # noqa: E402
    Config,
    EngineError,
    Usb,
    default_status_dir,
    iso_now,
    parse_env_file,
)

CONF_DIR = "/etc/beecodeai"
STATE_DIR = "/var/lib/beecodeai-backup"

# Repo-side templates use these placeholders; install.py renders them per deployment.
DEPLOYMENT_TOKEN = "__DEPLOYMENT__"
PREFIX_TOKEN = "__PREFIX__"
DEPLOY_ROOT_TOKEN = "__DEPLOY_ROOT__"


def log(message: str) -> None:
    print(message, flush=True)


class InstallError(Exception):
    """A failed install step; install.py exits non-zero (fail loud)."""


def conf_file(deployment: str) -> str:
    return os.path.join(CONF_DIR, f"backup-{deployment}.env")


def data_password(deployment: str) -> str:
    return os.path.join(CONF_DIR, f"restic-{deployment}-password")


def resolve_status_dir(deployment: str) -> str:
    """Single source: read the installed config, else the deployment default."""
    path = conf_file(deployment)
    if os.path.isfile(path):
        values = parse_env_file(path)
        value = values.get("BEECODEAI_BACKUP_STATUS_DIR") or ""
        if value:
            return value
    return default_status_dir(deployment)


def unit_name(base: str, deployment: str) -> str:
    stem, ext = os.path.splitext(base)
    return f"{stem}-{deployment}{ext}"


def deployment_units(deployment: str) -> list:
    return [
        unit_name("beecodeai-backup.service", deployment),
        unit_name("beecodeai-backup.timer", deployment),
        unit_name("beecodeai-restore-drill.service", deployment),
        unit_name("beecodeai-restore-drill.timer", deployment),
        *deployment_resume_units(deployment),
    ]


def deployment_timers(deployment: str) -> list:
    return [
        unit_name("beecodeai-backup.timer", deployment),
        unit_name("beecodeai-restore-drill.timer", deployment),
    ]


def deployment_resume_units(deployment: str) -> list:
    """Boot oneshot that restarts Gitea after a power loss in the backup window."""
    return [unit_name("beecodeai-backup-gitea-resume.service", deployment)]


def render(text: str, deployment: str, prefix: str, deploy_root: str = "") -> str:
    return (
        text.replace(DEPLOYMENT_TOKEN, deployment)
        .replace(PREFIX_TOKEN, prefix)
        .replace(DEPLOY_ROOT_TOKEN, deploy_root)
    )


def ensure_password(path: str) -> None:
    if not os.path.isfile(path):
        token = base64.b64encode(os.urandom(32)).decode("ascii")
        with open(path, "w", encoding="ascii") as handle:
            handle.write(token + "\n")
    os.chmod(path, 0o600)


def write_enabled_marker(deployment: str, status_dir: str) -> None:
    """Idempotent: keep enabledAt when the marker already exists and is enabled."""
    enabled_at = iso_now()
    marker = os.path.join(status_dir, "enabled.json")
    try:
        with open(marker, "r", encoding="utf-8") as handle:
            existing = json.load(handle)
        if isinstance(existing, dict) and existing.get("enabled") is True:
            prior = existing.get("enabledAt")
            if isinstance(prior, str) and prior:
                enabled_at = prior
    except (OSError, ValueError):
        pass
    os.makedirs(status_dir, exist_ok=True)
    os.chmod(status_dir, 0o755)
    document = {
        "schema": 1,
        "enabled": True,
        "deployment": deployment,
        "enabledAt": enabled_at,
    }
    tmp = marker + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(document, separators=(",", ":")) + "\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, marker)


def remove_enabled_marker(deployment: str) -> None:
    try:
        os.unlink(os.path.join(resolve_status_dir(deployment), "enabled.json"))
    except FileNotFoundError:
        pass


def _systemctl(*args: str) -> int:
    return subprocess.run(["systemctl", *args]).returncode


def disable_timers(deployment: str) -> None:
    subprocess.run(
        ["systemctl", "disable", "--now", *deployment_timers(deployment)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def enable_timers(deployment: str) -> None:
    if _systemctl("enable", "--now", *deployment_timers(deployment)) != 0:
        raise InstallError("systemctl enable --now timers failed")


def enable_units(deployment: str) -> None:
    """install_units() only copies; the boot oneshot must be enabled explicitly."""
    if _systemctl("enable", *deployment_resume_units(deployment)) != 0:
        raise InstallError("systemctl enable gitea resume unit failed")


def disable_units(deployment: str) -> None:
    subprocess.run(
        ["systemctl", "disable", "--now", *deployment_resume_units(deployment)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def daemon_reload() -> None:
    if _systemctl("daemon-reload") != 0:
        raise InstallError("systemctl daemon-reload failed")


def sync_bin(prefix: str) -> None:
    destination = os.path.join(prefix, "bin")
    os.makedirs(destination, mode=0o755, exist_ok=True)
    engine_src = os.path.join(HERE, "bin", "engine")
    engine_dst = os.path.join(destination, "engine")
    shutil.rmtree(engine_dst, ignore_errors=True)
    shutil.copytree(
        engine_src, engine_dst,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
    )
    entry_dst = os.path.join(destination, "beecodeai-backup")
    shutil.copy2(os.path.join(HERE, "bin", "beecodeai-backup"), entry_dst)
    os.chmod(entry_dst, 0o755)


def render_config(prefix: str, deployment: str, deploy_root: str) -> None:
    path = conf_file(deployment)
    if os.path.isfile(path):
        return
    with open(os.path.join(HERE, "config", "backup.env.example"), "r", encoding="utf-8") as handle:
        text = handle.read()
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(render(text, deployment, prefix, deploy_root))
    os.chmod(path, 0o644)


def install_units(prefix: str, deployment: str, deploy_root: str) -> None:
    for pattern in ("*.service", "*.timer"):
        for path in glob.glob(os.path.join(HERE, "systemd", pattern)):
            base = os.path.basename(path)
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read()
            destination = os.path.join("/etc/systemd/system", unit_name(base, deployment))
            with open(destination, "w", encoding="utf-8") as handle:
                handle.write(render(text, deployment, prefix, deploy_root))
            os.chmod(destination, 0o644)


def do_enable(prefix: str, deployment: str, deploy_root: str) -> int:
    status_dir = resolve_status_dir(deployment)
    for directory in (os.path.join(prefix, "bin"), CONF_DIR, STATE_DIR, status_dir):
        os.makedirs(directory, mode=0o755, exist_ok=True)
        os.chmod(directory, 0o755)
    sync_bin(prefix)
    render_config(prefix, deployment, deploy_root)
    status_dir = resolve_status_dir(deployment)
    install_units(prefix, deployment, deploy_root)
    ensure_password(data_password(deployment))
    write_enabled_marker(deployment, status_dir)
    daemon_reload()
    enable_timers(deployment)
    enable_units(deployment)
    log(f"backup engine enabled (prefix={prefix}, deployment={deployment})")
    log(f"edit {conf_file(deployment)}, mount the USB disk, then run: install.py --init-repos")
    log("restore drill needs no credentials; it verifies data + isolated Server health")
    return 0


def do_disable(deployment: str) -> int:
    disable_timers(deployment)
    disable_units(deployment)
    remove_enabled_marker(deployment)
    daemon_reload()
    log(f"backup engine disabled (deployment={deployment}); enabled.json removed")
    return 0


def do_uninstall(prefix: str, deployment: str) -> int:
    disable_timers(deployment)
    disable_units(deployment)
    remove_enabled_marker(deployment)
    for unit in deployment_units(deployment):
        try:
            os.unlink(os.path.join("/etc/systemd/system", unit))
        except FileNotFoundError:
            pass
    shutil.rmtree(prefix, ignore_errors=True)
    daemon_reload()
    log(f"backup engine uninstalled (deployment={deployment}; config and status kept)")
    return 0


def do_init_repos(deployment: str) -> int:
    if shutil.which("restic") is None:
        log("restic not installed; install it first")
        return 1
    path = conf_file(deployment)
    if not os.path.isfile(path):
        log(f"missing {path}; run install.py --enable first")
        return 1
    values = parse_env_file(path)
    ensure_password(data_password(deployment))
    mount = values.get("BEECODEAI_BACKUP_USB_MOUNT")
    device = values.get("BEECODEAI_BACKUP_USB_DEVICE")
    sentinel = values.get("BEECODEAI_BACKUP_USB_SENTINEL")
    if not mount or not device or not sentinel:
        log("config missing BEECODEAI_BACKUP_USB_DEVICE / _MOUNT / _SENTINEL")
        return 1
    data_repo = values.get("BEECODEAI_BACKUP_RESTIC_REPOSITORY")
    if not data_repo:
        log("config missing BEECODEAI_BACKUP_RESTIC_REPOSITORY")
        return 1
    # 复用引擎 Usb：挂载 -> 校验哨兵 -> 初始化仓 ->（本命令挂的才）卸载
    was_mounted = subprocess.run(
        ["mountpoint", "-q", mount], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    ).returncode == 0
    usb = Usb(Config(path, values))
    try:
        mounted = usb.mount()
    except EngineError as exc:
        log(f"USB 挂载失败：{exc}")
        return 1
    if not mounted:
        log(f"USB 挂载失败或哨兵缺失：设备 {device}，挂载点 {mount}")
        return 1
    try:
        os.makedirs(data_repo, exist_ok=True)
        if not os.path.isfile(os.path.join(data_repo, "config")):
            env = dict(os.environ, RESTIC_PASSWORD_FILE=data_password(deployment))
            if subprocess.run(["restic", "-r", data_repo, "init"], env=env).returncode != 0:
                log(f"restic init failed for {data_repo}")
                return 1
    finally:
        if not was_mounted:
            usb.umount()
    log(f"repository ready; keep an offline copy of {data_password(deployment)}")
    return 0


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="install.py", add_help=True)
    parser.add_argument("--prefix", default=None)
    parser.add_argument("--deployment", default="prod")
    parser.add_argument("--deploy-root", default="")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--enable", dest="mode", action="store_const", const="enable")
    group.add_argument("--disable", dest="mode", action="store_const", const="disable")
    group.add_argument("--uninstall", dest="mode", action="store_const", const="uninstall")
    group.add_argument("--init-repos", dest="mode", action="store_const", const="init")
    parser.set_defaults(mode="enable")
    return parser


def main(argv) -> int:
    args = _build_arg_parser().parse_args(argv)
    deployment = args.deployment
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", deployment or ""):
        log(f"invalid deployment code: {deployment!r}")
        return 1
    prefix = args.prefix or f"/var/lib/beecodeai-backup/{deployment}/app"
    deploy_root = args.deploy_root.rstrip("/")
    if args.mode == "enable" and not deploy_root:
        log("--deploy-root is required for --enable")
        return 1
    if os.geteuid() != 0:
        log("install.py must run as root")
        return 1
    if shutil.which("systemctl") is None:
        log("systemctl not found")
        return 1
    try:
        if args.mode == "disable":
            return do_disable(deployment)
        if args.mode == "uninstall":
            return do_uninstall(prefix, deployment)
        if args.mode == "init":
            return do_init_repos(deployment)
        return do_enable(prefix, deployment, deploy_root)
    except InstallError as exc:
        log(f"install failed: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
