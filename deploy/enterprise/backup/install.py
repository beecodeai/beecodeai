#!/usr/bin/env python3
"""Install / disable / uninstall the BeeCodeAI enterprise backup engine; init repos.

Usage:
    install.py [--prefix DIR] [--deployment CODE]
               [--enable|--disable|--uninstall|--init-repos]

The enabled marker $STATUS_DIR/enabled.json is written here and never by the
backup commands. Only the Python standard library is used.
"""
from __future__ import annotations

import argparse
import base64
import glob
import json
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "bin"))

from engine.core import iso_now, parse_env_file  # noqa: E402

CONF_DIR = "/etc/beecodeai"
CONF_FILE = os.path.join(CONF_DIR, "backup.env")
STATE_DIR = "/var/lib/beecodeai-backup"
STATUS_DIR = os.path.join(STATE_DIR, "status")
DATA_PASS = os.path.join(CONF_DIR, "restic-password")
KEY_PASS = os.path.join(CONF_DIR, "restic-key-password")
ENABLED_MARKER = os.path.join(STATUS_DIR, "enabled.json")

UNITS = [
    "beecodeai-backup.service",
    "beecodeai-backup.timer",
    "beecodeai-restore-drill.service",
    "beecodeai-restore-drill.timer",
    "beecodeai-restic-check.service",
    "beecodeai-restic-check.timer",
]
TIMERS = [
    "beecodeai-backup.timer",
    "beecodeai-restore-drill.timer",
    "beecodeai-restic-check.timer",
]
# Files replaced by the Python implementation; removed on upgrade.
LEGACY_BIN = [
    "backup.sh", "restore.sh", "restore-drill.sh", "restic-check.sh",
    "usb.sh", "lib.sh", "audit.sh", "audit.mjs",
]


def log(message: str) -> None:
    print(message, flush=True)


class InstallError(Exception):
    """A failed install step; install.py exits non-zero (fail loud)."""


def ensure_password(path: str) -> None:
    if not os.path.isfile(path):
        token = base64.b64encode(os.urandom(32)).decode("ascii")
        with open(path, "w", encoding="ascii") as handle:
            handle.write(token + "\n")
    os.chmod(path, 0o600)


def write_enabled_marker(deployment: str) -> None:
    os.makedirs(STATUS_DIR, exist_ok=True)
    os.chmod(STATUS_DIR, 0o755)
    document = {
        "schema": 1,
        "enabled": True,
        "deployment": deployment,
        "since": iso_now(),
    }
    tmp = ENABLED_MARKER + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(document, separators=(",", ":")) + "\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, ENABLED_MARKER)


def remove_enabled_marker() -> None:
    try:
        os.unlink(ENABLED_MARKER)
    except FileNotFoundError:
        pass


def _systemctl(*args: str) -> int:
    return subprocess.run(["systemctl", *args]).returncode


def disable_timers() -> None:
    subprocess.run(
        ["systemctl", "disable", "--now", *TIMERS],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def enable_timers() -> None:
    if _systemctl("enable", "--now", *TIMERS) != 0:
        raise InstallError("systemctl enable --now timers failed")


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
    for name in LEGACY_BIN:
        path = os.path.join(destination, name)
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        elif os.path.exists(path):
            os.remove(path)


def install_units() -> None:
    for pattern in ("*.service", "*.timer"):
        for path in glob.glob(os.path.join(HERE, "systemd", pattern)):
            shutil.copy2(path, os.path.join("/etc/systemd/system", os.path.basename(path)))


def do_enable(prefix: str, deployment: str) -> int:
    for directory in (os.path.join(prefix, "bin"), CONF_DIR, STATE_DIR, STATUS_DIR):
        os.makedirs(directory, mode=0o755, exist_ok=True)
        os.chmod(directory, 0o755)
    sync_bin(prefix)
    install_units()
    if not os.path.isfile(CONF_FILE):
        shutil.copy2(os.path.join(HERE, "config", "backup.env.example"), CONF_FILE)
        os.chmod(CONF_FILE, 0o644)
    ensure_password(DATA_PASS)
    ensure_password(KEY_PASS)
    write_enabled_marker(deployment)
    daemon_reload()
    enable_timers()
    log(f"backup engine enabled (prefix={prefix}, deployment={deployment})")
    log(f"edit {CONF_FILE}, mount the USB disk, then run: install.py --init-repos")
    log(f"drill credentials (0600): put BEECODEAI_BACKUP_DRILL_TOKEN in /etc/beecodeai/drill.env, not in {CONF_FILE}")
    return 0


def do_disable() -> int:
    disable_timers()
    remove_enabled_marker()
    daemon_reload()
    log("backup engine disabled; enabled.json removed")
    return 0


def do_uninstall(prefix: str) -> int:
    disable_timers()
    remove_enabled_marker()
    for unit in UNITS:
        try:
            os.unlink(os.path.join("/etc/systemd/system", unit))
        except FileNotFoundError:
            pass
    shutil.rmtree(prefix, ignore_errors=True)
    daemon_reload()
    log("backup engine uninstalled (config and status kept)")
    return 0


def do_init_repos() -> int:
    if shutil.which("restic") is None:
        log("restic not installed; install it first")
        return 1
    if not os.path.isfile(CONF_FILE):
        log(f"missing {CONF_FILE}; run install.py --enable first")
        return 1
    values = parse_env_file(CONF_FILE)
    ensure_password(DATA_PASS)
    ensure_password(KEY_PASS)
    mount = values.get("BEECODEAI_BACKUP_USB_MOUNT")
    if not mount:
        log("config missing BEECODEAI_BACKUP_USB_MOUNT")
        return 1
    if subprocess.run(
        ["mountpoint", "-q", mount], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    ).returncode != 0:
        log(f"USB not mounted at {mount}")
        return 1
    data_repo = values.get("BEECODEAI_BACKUP_RESTIC_REPOSITORY")
    key_repo = values.get("BEECODEAI_BACKUP_KEY_REPOSITORY")
    if not data_repo or not key_repo:
        log("config missing BEECODEAI_BACKUP_RESTIC_REPOSITORY / BEECODEAI_BACKUP_KEY_REPOSITORY")
        return 1
    os.makedirs(data_repo, exist_ok=True)
    os.makedirs(key_repo, exist_ok=True)
    for repository, password_file in ((data_repo, DATA_PASS), (key_repo, KEY_PASS)):
        if not os.path.isfile(os.path.join(repository, "config")):
            env = dict(os.environ, RESTIC_PASSWORD_FILE=password_file)
            if subprocess.run(["restic", "-r", repository, "init"], env=env).returncode != 0:
                log(f"restic init failed for {repository}")
                return 1
    log(f"repositories ready; keep offline copies of {DATA_PASS} and {KEY_PASS}")
    return 0


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="install.py", add_help=True)
    parser.add_argument("--prefix", default="/opt/beecodeai/backup")
    parser.add_argument("--deployment", default="prod")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--enable", dest="mode", action="store_const", const="enable")
    group.add_argument("--disable", dest="mode", action="store_const", const="disable")
    group.add_argument("--uninstall", dest="mode", action="store_const", const="uninstall")
    group.add_argument("--init-repos", dest="mode", action="store_const", const="init")
    parser.set_defaults(mode="enable")
    return parser


def main(argv) -> int:
    args = _build_arg_parser().parse_args(argv)
    if os.geteuid() != 0:
        log("install.py must run as root")
        return 1
    if shutil.which("systemctl") is None:
        log("systemctl not found")
        return 1
    try:
        if args.mode == "disable":
            return do_disable()
        if args.mode == "uninstall":
            return do_uninstall(args.prefix)
        if args.mode == "init":
            return do_init_repos()
        return do_enable(args.prefix, args.deployment)
    except InstallError as exc:
        log(f"install failed: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
