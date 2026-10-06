"""Automated restore drill: restore latest, audit, smoke the API, record rtoMs."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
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
    http_post_json,
    log,
    require_cmd,
)


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="beecodeai-backup restore-drill", add_help=True)
    parser.add_argument("--keep", action="store_true")
    return parser


def _restored_users(pg: str) -> int:
    result = subprocess.run(
        ["docker", "exec", pg, "psql", "-U", "beecodeai", "-d", "beecodeai", "-Atqc", "select count(*) from users"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return 0
    try:
        return int((result.stdout or b"").decode().strip() or "0")
    except ValueError:
        return 0


def _login(api: str, email: str, password: str):
    try:
        response = http_post_json(f"{api}/auth/login", {"email": email, "password": password})
    except Exception:
        return None
    if isinstance(response, dict):
        return response.get("token")
    return None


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

        restored_users = _restored_users(state.pg)
        token = os.environ.get("BEECODEAI_BACKUP_DRILL_TOKEN", "")
        api = f"http://127.0.0.1:{drill_port}/api"
        if not token:
            email = os.environ.get("BEECODEAI_BACKUP_DRILL_EMAIL", "")
            password = os.environ.get("BEECODEAI_BACKUP_DRILL_PASSWORD", "")
            if email and password:
                token = _login(api, email, password) or ""
                if not token:
                    die("smoke_failed", "auth/login returned no token")
        if not token and restored_users != 0:
            die("smoke_credentials_missing", f"restored data is non-empty (users={restored_users}) but no drill credentials are configured")
        if token:
            headers = {"Authorization": f"Bearer {token}"}
            for method in ("auth/me", "repo/list", "task/list"):
                try:
                    http_post_json(f"{api}/{method}", {}, headers)
                except Exception as exc:
                    die("smoke_failed", f"RPC {method} failed: {exc}")
            try:
                listing = http_post_json(f"{api}/task/list", {}, headers)
            except Exception as exc:
                die("smoke_failed", f"RPC task/list failed: {exc}")
            task_id = None
            if isinstance(listing, dict) and listing.get("items"):
                task_id = listing["items"][0].get("id")
            if task_id is not None:
                try:
                    http_post_json(f"{api}/task/get", {"id": task_id}, headers)
                except Exception as exc:
                    die("smoke_failed", f"task/get failed: {exc}")
                try:
                    http_post_json(f"{api}/task/getEvents", {"taskId": task_id}, headers)
                except Exception as exc:
                    die("smoke_failed", f"task/getEvents failed: {exc}")
        else:
            log("drill: database is empty; skipping authenticated RPC smoke")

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
