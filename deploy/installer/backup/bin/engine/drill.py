"""Automated restore drill: restore latest, audit, check isolated server health, record recoveryDurationMs."""
from __future__ import annotations

import argparse
import os
import shutil
import time
import traceback

from . import audit, gitea, restore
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
    parser = argparse.ArgumentParser(prog="beecodeai-backup restore-drill", add_help=True)
    parser.add_argument("--keep", action="store_true")
    return parser


def run(argv):
    args = _build_arg_parser().parse_args(argv)
    cfg = Config.load(strict=False)
    record = Run("drill", cfg)
    record.start_status()
    usb = Usb(cfg)
    drill_code = ""
    drill_dir = ""
    restore_start = None
    rto_ms = 0
    exit_code = 0
    try:
        if cfg.error:
            die("config", cfg.error)
        require_cmd("docker")
        require_cmd("restic")
        record.deployment = cfg.need("BEECODEAI_BACKUP_DEPLOYMENT")
        # Each deployment gets its own drill code and data dir so leftovers never collide.
        drill_code = f"{record.deployment}-drill"
        drill_dir = os.path.join("/var/lib/beecodeai-backup/restore-drill", record.deployment)
        if not record.lock.acquire():
            record.result = RESULT_SKIPPED
            record.error_code = "locked"
            record.error_message = "已有其他备份任务在运行，本次跳过"
            return 0
        if not record.usb_lock.acquire(blocking=True):
            die("mount_error", f"无法获取备份盘锁：{record.usb_lock.path}")
        record.phase("restore")
        if not usb.mount():
            die("mount_error", "备份盘挂载失败或哨兵缺失")
        restore.iso_down(drill_code)

        restore_start = time.monotonic()
        state = restore.restore_data(cfg, drill_code, drill_dir, "latest", force=True)
        try:
            record.phase("audit")
            audit.run(
                dump=state.dump, attachments=state.attachments,
                manifest=state.manifest, target_pg=state.pg,
            )
        except audit.AuditError as exc:
            die("audit_failed", f"恢复数据与备份清单不一致：{exc}")

        if state.gitea_dump:
            record.phase("gitea_restore")
            gitea_image = gitea.require_image()
            gitea_data = os.path.join(drill_dir, "gitea-data")
            gitea.prepare_data(state.gitea_etc, state.gitea_repos, gitea_data)
            gitea_container = f"beecodeai-gitea-{drill_code}"
            gitea.start_isolated(
                gitea_container,
                state.net,
                state.pg,
                gitea_image,
                gitea_data,
                state.gitea_database,
            )
            if not gitea.wait_health(gitea_container):
                die("gitea_unhealthy", "恢复后隔离 Gitea 未通过健康检查")
            gitea.regenerate(gitea_container)
            if not gitea.wait_health(gitea_container):
                die("gitea_unhealthy", "Gitea 重建 keys/hooks 后未通过健康检查")
            gitea.verify_repositories(
                gitea_container, os.path.join(gitea_data, "git", "repositories")
            )
            log("drill: isolated Gitea healthy (regenerate keys/hooks + git fsck)")

        record.phase("smoke")
        # Empty port -> Docker picks an ephemeral host port, then we read it back.
        restore.restore_server(cfg, state, drill_code, "")
        if not restore.iso_wait_health(state.port):
            die("smoke_failed", "恢复后隔离 Server 未通过健康检查")
        log("drill: isolated server healthy (data audit + public health check)")

        rto_ms = int((time.monotonic() - restore_start) * 1000)
        record.recovery_duration_ms = rto_ms
        record.result = RESULT_SUCCESS
        record.error_code = ""
        record.error_message = ""
        log(f"restore drill ok: recoveryDurationMs={rto_ms} target={drill_code}")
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
        if restore_start is not None:
            rto_ms = int((time.monotonic() - restore_start) * 1000)
        record.recovery_duration_ms = rto_ms
        if record.lock.held:
            if not args.keep and drill_dir:
                restore.iso_down(drill_code)
                shutil.rmtree(drill_dir, ignore_errors=True)
            usb.umount()
        if record.usb_lock.held:
            record.usb_lock.release()
        if record.lock.held:
            record.lock.release()
        record.finalize()
    if record.status_failed:
        exit_code = 1
    return exit_code
