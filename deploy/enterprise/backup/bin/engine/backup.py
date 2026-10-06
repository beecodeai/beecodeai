"""Backup command: DB dump + attachments -> restic data repo, deploy.env -> key repo."""
from __future__ import annotations

import json
import os
import shutil
import subprocess

from .core import (
    RESULT_SUCCESS,
    RESULT_SKIPPED,
    Config,
    EngineError,
    Run,
    Usb,
    count_regular_files,
    die,
    du_sb,
    ensure_status_dir,
    iso_now,
    log,
    parse_env_file,
    require_cmd,
    scan_dir_for_secret,
    sha256_file,
    SECRET_SCAN_KEYS,
)

TABLES_SQL = (
    "select coalesce(jsonb_object_agg(tablename, c), '{}'::jsonb)::text from "
    "(select tablename, (xpath('/row/c/text()', query_to_xml(format('select count(*)::int as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::int as c from pg_tables where schemaname='public') s"
)

_ATTACHMENTS_DIR = "/var/lib/beecodeai-server/attachments"
_ATTACHMENTS_LIST_CMD = r'cd /var/lib/beecodeai-server/attachments 2>/dev/null && find . -type f -printf "%P\t%s\n"; exit 0'


def parse_args(argv):
    dry_run = False
    keep_stage = False
    for arg in argv:
        if arg == "--dry-run":
            dry_run = True
        elif arg == "--keep-stage":
            keep_stage = True
        else:
            die("config", f"unknown arg: {arg}")
    return dry_run, keep_stage


def count_tables(cfg: Config) -> str:
    result = subprocess.run(
        [
            "docker", "exec", cfg.need("BEECODEAI_BACKUP_PG_CONTAINER"),
            "psql", "-U", cfg.need("BEECODEAI_BACKUP_DB_USER"),
            "-d", cfg.need("BEECODEAI_BACKUP_DB"), "-Atqc", TABLES_SQL,
        ],
        stdout=subprocess.PIPE,
    )
    if result.returncode != 0:
        # Shell parity: the old script relied on set -e here, which failed the
        # run with errorCode=unknown rather than dump_failed.
        die("unknown", "cannot read table row counts")
    return (result.stdout or b"").decode("utf-8", "replace").strip()


def restic_last_snapshot_id(cfg: Config) -> str:
    env = dict(
        os.environ,
        RESTIC_REPOSITORY=cfg.need("BEECODEAI_BACKUP_RESTIC_REPOSITORY"),
        RESTIC_PASSWORD_FILE=cfg.need("BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
    )
    result = subprocess.run(
        ["restic", "snapshots", "--latest", "1", "--json"],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    try:
        snapshots = json.loads((result.stdout or b"").decode("utf-8"))
        if snapshots:
            return snapshots[0].get("short_id", "") or ""
    except (ValueError, UnicodeDecodeError):
        pass
    return ""


def scan_secrets(cfg: Config, stage: str) -> None:
    env_file = cfg.need("BEECODEAI_BACKUP_DEPLOY_ENV")
    if not os.path.isfile(env_file) or not os.access(env_file, os.R_OK):
        die("config", f"deploy.env not readable: {env_file}")
    values = parse_env_file(env_file)
    for key in SECRET_SCAN_KEYS:
        value = values.get(key) or ""
        if not value:
            continue
        if scan_dir_for_secret(stage, value):
            die("secret_scan_failed", "a secret value from deploy.env appears in staged backup data")


def run(argv):
    cfg = Config.load(strict=False)
    record = Run("backup", cfg)
    usb = Usb(cfg)
    stage = None
    keep_stage = False
    try:
        if cfg.error:
            die("config", cfg.error)
        dry_run, keep_stage = parse_args(argv)
        require_cmd("docker")
        require_cmd("restic")
        record.deployment = cfg.need("BEECODEAI_BACKUP_DEPLOYMENT")
        stage = cfg.need("BEECODEAI_BACKUP_STAGE_DIR")
        if not stage.startswith("/var/lib/beecodeai-backup/"):
            die("config", f"refusing to use unexpected stage dir: {stage}")
        record.status_dir = cfg.need("BEECODEAI_BACKUP_STATUS_DIR")
        ensure_status_dir(record.status_dir)

        # A skipped run must not touch resources the lock holder is using.
        if not record.lock.acquire():
            record.result = RESULT_SKIPPED
            record.error_code = "locked"
            return 0
        record.lock.held = True

        pg_container = cfg.need("BEECODEAI_BACKUP_PG_CONTAINER")
        server_container = cfg.need("BEECODEAI_BACKUP_SERVER_CONTAINER")

        # 1) preflight + window mount
        result = subprocess.run(
            ["docker", "inspect", "-f", "{{.State.Health.Status}}", pg_container],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        if result.returncode != 0 or (result.stdout or b"").decode().strip() != "healthy":
            die("pg_unhealthy", f"postgres container not healthy: {pg_container}")
        if not usb.mount():
            die("mount_error", "USB mount failed or sentinel missing")

        result = subprocess.run(
            ["docker", "inspect", "-f", "{{.Config.Image}}", server_container],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        image = (result.stdout or b"").decode().strip() if result.returncode == 0 else ""
        record.server_build_id = image.rsplit(":", 1)[1] if ":" in image else ""

        # 2) pg_dump with row-count consistency retry
        shutil.rmtree(stage, ignore_errors=True)
        os.makedirs(stage, mode=0o700)
        os.chmod(stage, 0o700)
        tables_json = ""
        attempt = 0
        while True:
            attempt += 1
            before = count_tables(cfg)
            tmp_dump = os.path.join(stage, "db.dump.tmp")
            with open(tmp_dump, "wb") as handle:
                dump = subprocess.run(
                    [
                        "docker", "exec", pg_container,
                        "pg_dump", "-Fc", "--no-owner", "--no-acl",
                        "-U", cfg.need("BEECODEAI_BACKUP_DB_USER"),
                        "-d", cfg.need("BEECODEAI_BACKUP_DB"),
                    ],
                    stdout=handle,
                )
            if dump.returncode != 0:
                die("dump_failed", "pg_dump failed")
            if os.path.getsize(tmp_dump) == 0:
                die("dump_failed", "pg_dump produced an empty file")
            after = count_tables(cfg)
            if before == after:
                tables_json = after
                break
            if attempt >= 3:
                log("row counts changed across 3 dump attempts; using latest counts")
                tables_json = after
                break
            log(f"row counts changed during dump (attempt {attempt}); retrying")
        dump_path = os.path.join(stage, "db.dump")
        os.replace(tmp_dump, dump_path)
        os.chmod(dump_path, 0o600)
        record.db_dump_bytes = os.path.getsize(dump_path)

        # 3) attachments: snapshot the source list first, then copy, then verify
        attachments_dir = os.path.join(stage, "attachments")
        os.makedirs(attachments_dir, exist_ok=True)
        source_list = os.path.join(stage, "attachments.source.list")
        listing = subprocess.run(
            ["docker", "exec", server_container, "sh", "-c", _ATTACHMENTS_LIST_CMD],
            stdout=subprocess.PIPE,
        )
        if listing.returncode != 0:
            die("attachments_failed", "cannot list source attachments")
        with open(source_list, "wb") as handle:
            handle.write(listing.stdout or b"")
        copy = subprocess.run(
            ["docker", "cp", f"{server_container}:{_ATTACHMENTS_DIR}/.", attachments_dir + "/"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if copy.returncode != 0:
            die("attachments_failed", "attachments copy failed")
        if os.path.getsize(source_list) > 0:
            with open(source_list, "r", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    rel, _, size = line.rstrip("\n").partition("\t")
                    if not rel:
                        continue
                    dst = os.path.join(attachments_dir, rel)
                    try:
                        ok = os.path.isfile(dst) and os.path.getsize(dst) == int(size)
                    except (OSError, ValueError):
                        ok = False
                    if not ok:
                        die("attachments_failed", f"attachment missing or size mismatch in backup: {rel}")
        os.chmod(attachments_dir, 0o700)
        for dirpath, _dirnames, filenames in os.walk(attachments_dir):
            for name in filenames:
                try:
                    os.chmod(os.path.join(dirpath, name), 0o600)
                except OSError:
                    pass
        record.attachments_bytes = du_sb(attachments_dir) or 0
        attachment_files = count_regular_files(attachments_dir)

        # 4) manifest
        db_sha = sha256_file(dump_path)
        manifest = {
            "schema": 1,
            "deployment": record.deployment,
            "createdAt": iso_now(),
            "serverBuildId": record.server_build_id,
            "db": {"file": "db.dump", "bytes": record.db_dump_bytes, "sha256": db_sha},
            "attachments": {"files": attachment_files, "bytes": record.attachments_bytes},
            "tables": json.loads(tables_json) if tables_json else {},
        }
        manifest_path = os.path.join(stage, "MANIFEST.json")
        with open(manifest_path, "w", encoding="utf-8") as handle:
            json.dump(manifest, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.chmod(manifest_path, 0o600)

        # 5) secret-leak self-check
        scan_secrets(cfg, stage)

        if dry_run:
            record.result = RESULT_SUCCESS
            record.error_code = "dry_run"
            log(
                f"dry-run ok: db={record.db_dump_bytes} "
                f"attachments={record.attachments_bytes} files={attachment_files}"
            )
            return 0

        # 6) data repo
        data_env = dict(
            os.environ,
            RESTIC_REPOSITORY=cfg.need("BEECODEAI_BACKUP_RESTIC_REPOSITORY"),
            RESTIC_PASSWORD_FILE=cfg.need("BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
        )
        if subprocess.run(
            ["restic", "backup", stage, "--tag", f"deployment={record.deployment}"],
            env=data_env, stdout=subprocess.DEVNULL,
        ).returncode != 0:
            die("restic_failed", "data repo backup failed")
        record.snapshot_id = restic_last_snapshot_id(cfg)
        forget = [
            "restic", "forget",
            "--keep-daily", cfg.get("BEECODEAI_BACKUP_KEEP_DAILY", "14"),
            "--keep-weekly", cfg.get("BEECODEAI_BACKUP_KEEP_WEEKLY", "8"),
        ]
        hourly = cfg.get("BEECODEAI_BACKUP_KEEP_HOURLY", "0")
        if hourly != "0":
            forget += ["--keep-hourly", hourly]
        forget.append("--prune")
        if subprocess.run(forget, env=data_env, stdout=subprocess.DEVNULL).returncode != 0:
            die("restic_failed", "restic forget/prune failed (data repo)")

        # 7) key repo
        key_env = dict(
            os.environ,
            RESTIC_REPOSITORY=cfg.need("BEECODEAI_BACKUP_KEY_REPOSITORY"),
            RESTIC_PASSWORD_FILE=cfg.need("BEECODEAI_BACKUP_KEY_PASSWORD_FILE"),
        )
        if subprocess.run(
            ["restic", "backup", cfg.need("BEECODEAI_BACKUP_DEPLOY_ENV"),
             "--tag", f"deployment={record.deployment}"],
            env=key_env, stdout=subprocess.DEVNULL,
        ).returncode != 0:
            die("restic_failed", "key repo backup failed")
        if subprocess.run(
            ["restic", "forget",
             "--keep-daily", cfg.get("BEECODEAI_BACKUP_KEEP_DAILY", "14"),
             "--keep-weekly", cfg.get("BEECODEAI_BACKUP_KEEP_WEEKLY", "8"),
             "--prune"],
            env=key_env, stdout=subprocess.DEVNULL,
        ).returncode != 0:
            die("restic_failed", "restic forget/prune failed (key repo)")

        record.repo_total_bytes = du_sb(cfg.need("BEECODEAI_BACKUP_USB_MOUNT")) or 0
        record.result = RESULT_SUCCESS
        record.error_code = ""
        log(
            f"backup ok: snapshot={record.snapshot_id} db={record.db_dump_bytes} "
            f"attachments={record.attachments_bytes} files={attachment_files}"
        )
        return 0
    except EngineError as exc:
        record.result = "failure"
        record.error_code = exc.code
        raise
    finally:
        if record.lock.held:
            if stage and not keep_stage:
                shutil.rmtree(stage, ignore_errors=True)
            usb.umount()
            record.lock.release()
        record.finalize()
