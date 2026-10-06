"""restic repository integrity check (data + key repos)."""
from __future__ import annotations

import argparse
import os
import subprocess
import traceback

from .core import (
    RESULT_SUCCESS,
    RESULT_SKIPPED,
    Config,
    EngineError,
    Interrupted,
    Run,
    Usb,
    die,
    log,
    require_cmd,
)


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="beecodeai-backup check", add_help=True)
    return parser


def run(argv):
    _build_arg_parser().parse_args(argv)
    cfg = Config.load(strict=False)
    record = Run("check", cfg)
    record.start_status()
    usb = Usb(cfg)
    exit_code = 0
    try:
        if cfg.error:
            die("config", cfg.error)
        require_cmd("restic")
        record.deployment = cfg.get("BEECODEAI_BACKUP_DEPLOYMENT") or ""
        if not record.lock.acquire():
            record.result = RESULT_SKIPPED
            record.error_code = "locked"
            record.error_message = "已有其他备份任务在运行，本次跳过"
            return 0
        if not record.usb_lock.acquire(blocking=True):
            die("mount_error", f"无法获取备份盘锁：{record.usb_lock.path}")
        record.phase("data_check")
        if not usb.mount():
            die("mount_error", "备份盘挂载失败或哨兵缺失")
        repositories = (
            ("data", "BEECODEAI_BACKUP_RESTIC_REPOSITORY", "BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
            ("key", "BEECODEAI_BACKUP_KEY_REPOSITORY", "BEECODEAI_BACKUP_KEY_PASSWORD_FILE"),
        )
        for name, repo_key, password_key in repositories:
            record.phase("data_check" if name == "data" else "key_check")
            env = dict(
                os.environ,
                RESTIC_REPOSITORY=cfg.need(repo_key),
                RESTIC_PASSWORD_FILE=cfg.need(password_key),
            )
            if subprocess.run(
                ["restic", "check", "--read-data"], env=env, stdout=subprocess.DEVNULL
            ).returncode != 0:
                die("check_failed", f"{'数据仓' if name == 'data' else '密钥仓'}全量校验失败")
        record.result = RESULT_SUCCESS
        record.error_code = ""
        record.error_message = ""
        log("restic check ok (full)")
    except EngineError as exc:
        record.fail(exc.code, str(exc))
        exit_code = 1
        log(f"ERROR[{exc.code}]: {exc}")
    except Interrupted as exc:
        record.fail("unknown", str(exc))
        exit_code = 128 + exc.signum
        log(str(exc))
    except Exception as exc:
        record.fail("unknown", str(exc))
        exit_code = 1
        log(f"ERROR[unknown]: {exc}")
        traceback.print_exc()
    finally:
        if record.lock.held:
            usb.umount()
        if record.usb_lock.held:
            record.usb_lock.release()
        if record.lock.held:
            record.lock.release()
        record.finalize()
    if record.status_failed:
        exit_code = 1
    return exit_code
