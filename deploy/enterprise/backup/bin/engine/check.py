"""restic repository integrity check (data + key repos)."""
from __future__ import annotations

import argparse
import os
import subprocess

from .core import (
    RESULT_SUCCESS,
    RESULT_SKIPPED,
    Config,
    EngineError,
    Run,
    Usb,
    die,
    log,
    require_cmd,
)


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="beecodeai-backup check", add_help=True)
    parser.add_argument("--full", action="store_true")
    return parser


def run(argv):
    args = _build_arg_parser().parse_args(argv)
    cfg = Config.load(strict=False)
    record = Run("check", cfg)
    usb = Usb(cfg)
    try:
        if cfg.error:
            die("config", cfg.error)
        require_cmd("restic")
        record.deployment = cfg.get("BEECODEAI_BACKUP_DEPLOYMENT") or ""
        if not record.lock.acquire():
            record.result = RESULT_SKIPPED
            record.error_code = "locked"
            return 0
        record.lock.held = True
        if not usb.mount():
            die("mount_error", "USB mount failed or sentinel missing")
        repositories = (
            ("data", "BEECODEAI_BACKUP_RESTIC_REPOSITORY", "BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
            ("key", "BEECODEAI_BACKUP_KEY_REPOSITORY", "BEECODEAI_BACKUP_KEY_PASSWORD_FILE"),
        )
        for name, repo_key, password_key in repositories:
            env = dict(
                os.environ,
                RESTIC_REPOSITORY=cfg.need(repo_key),
                RESTIC_PASSWORD_FILE=cfg.need(password_key),
            )
            if args.full:
                command = ["restic", "check", "--read-data"]
                label = f"{name} repo full check failed"
            else:
                command = ["restic", "check", f"--read-data-subset={cfg.get('BEECODEAI_BACKUP_CHECK_SUBSET', '5%')}"]
                label = f"{name} repo check failed"
            if subprocess.run(command, env=env, stdout=subprocess.DEVNULL).returncode != 0:
                die("check_failed", label)
        record.result = RESULT_SUCCESS
        record.error_code = ""
        log(f"restic check ok (full={args.full})")
        return 0
    except EngineError as exc:
        record.result = "failure"
        record.error_code = exc.code
        raise
    finally:
        if record.lock.held:
            usb.umount()
            record.lock.release()
        record.finalize()
