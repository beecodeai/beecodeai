"""Automated restore drill: restore latest, audit, check isolated server health, record rtoMs."""
from __future__ import annotations

import argparse
import shutil
import time

from . import audit, restore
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
    parser = argparse.ArgumentParser(prog="beecodeai-backup restore-drill", add_help=True)
    parser.add_argument("--keep", action="store_true")
    return parser


def run(argv):
    args = _build_arg_parser().parse_args(argv)
    cfg = Config.load(strict=False)
    record = Run("drill", cfg)
    usb = Usb(cfg)
    drill_code = restore.DEFAULT_DRILL_CODE
    drill_dir = restore.DEFAULT_DRILL_DIR
    drill_port = restore.DEFAULT_DRILL_PORT
    rto_ms = 0
    restore_start = None
    try:
        if cfg.error:
            die("config", cfg.error)
        require_cmd("docker")
        require_cmd("restic")
        record.deployment = cfg.need("BEECODEAI_BACKUP_DEPLOYMENT")
        if drill_code == record.deployment:
            die("config", f"drill code collides with live deployment: {drill_code}")
        if not record.lock.acquire():
            record.result = RESULT_SKIPPED
            record.error_code = "locked"
            return 0
        record.lock.held = True
        if not usb.mount():
            die("mount_error", "USB mount failed or sentinel missing")
        restore.iso_down(drill_code)

        restore_start = time.monotonic()
        state = restore.restore_data(cfg, drill_code, drill_dir, "latest", "latest", force=True)
        try:
            audit.run(
                dump=state.dump, attachments=state.attachments,
                manifest=state.manifest, target_pg=state.pg,
            )
        except audit.AuditError as exc:
            die("audit_failed", f"audit failed: {exc}")

        restore.restore_server(cfg, state, drill_code, drill_port)
        if not restore.iso_wait_health(drill_port):
            die("smoke_failed", "isolated server did not become healthy")
        log("drill: isolated server healthy (data audit + public health check)")

        rto_ms = int((time.monotonic() - restore_start) * 1000)
        record.extra = {"rtoMs": rto_ms}
        record.result = RESULT_SUCCESS
        record.error_code = ""
        log(f"restore drill ok: rtoMs={rto_ms} target={drill_code}")
        return 0
    except EngineError as exc:
        record.result = "failure"
        record.error_code = exc.code
        raise
    finally:
        if restore_start is not None:
            rto_ms = int((time.monotonic() - restore_start) * 1000)
        record.extra = {"rtoMs": rto_ms}
        if record.lock.held:
            if not args.keep:
                restore.iso_down(drill_code)
                shutil.rmtree(drill_dir, ignore_errors=True)
            usb.umount()
            record.lock.release()
        record.finalize()
