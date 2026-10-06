"""Isolated restore: data repo + key repo -> throwaway PG/attachments/server."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass

from .core import (
    Config,
    EngineError,
    JobLock,
    Usb,
    die,
    http_post_json,
    log,
    parse_env_file,
    require_cmd,
)

DEFAULT_PG_IMAGE = "postgres:17.11-bookworm"
SERVER_INTERNAL_PORT = 9630
BACKUP_TREE = "/var/lib/beecodeai-backup/"
DEFAULT_DRILL_CODE = "drill"
DEFAULT_DRILL_DIR = "/var/lib/beecodeai-backup/restore-drill"
DEFAULT_DRILL_PORT = "19630"


@dataclass
class RestoreState:
    code: str
    data_dir: str
    stage: str
    env_path: str
    env: dict
    server_build_id: str
    net: str
    pg: str
    server: str
    attachments_volume: str
    pg_volume: str
    port: str
    dump: str = ""
    attachments: str = ""
    manifest: str = ""


def validate_data_dir(data_dir: str, force: bool):
    """Return the resolved data dir, or None when it is unsafe/refused."""
    if not data_dir.startswith(BACKUP_TREE):
        return None
    real = os.path.realpath(data_dir)
    if not real.startswith(BACKUP_TREE):
        return None
    if os.path.exists(real) and os.listdir(real) and not force:
        log(f"data-dir exists and is not empty: {real} (pass --force to overwrite)")
        return None
    return real


def _pg_image(cfg: Config) -> str:
    return cfg.get("RESTORE_PG_IMAGE", DEFAULT_PG_IMAGE)


def iso_down(code: str) -> None:
    subprocess.run(
        ["docker", "rm", "-f", f"beecodeai-server-{code}", f"beecodeai-postgres-{code}"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["docker", "volume", "rm", f"beecodeai-{code}-pgdata", f"beecodeai-{code}-server-attachments"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["docker", "network", "rm", f"beecodeai-{code}-iso"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def iso_wait_pg(pg: str) -> bool:
    for _ in range(90):
        if subprocess.run(
            ["docker", "exec", pg, "psql", "-U", "beecodeai", "-d", "beecodeai", "-Atqc", "select 1"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ).returncode == 0:
            return True
        time.sleep(1)
    return False


def iso_wait_health(port: str) -> bool:
    for _ in range(90):
        try:
            http_post_json(f"http://127.0.0.1:{port}/api/server/health", {}, timeout=2.0)
            return True
        except Exception:
            time.sleep(1)
    return False


def _restic_restore(cfg: Config, repository_key: str, password_key: str, snapshot: str, target: str, code: str) -> None:
    env = dict(
        os.environ,
        RESTIC_REPOSITORY=cfg.need(repository_key),
        RESTIC_PASSWORD_FILE=cfg.need(password_key),
    )
    result = subprocess.run(
        ["restic", "restore", snapshot, "--target", target],
        env=env, stdout=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die(code, "restic restore failed")


def restore_data(cfg: Config, code: str, data_dir: str, data_snap: str, key_snap: str, force: bool) -> RestoreState:
    real = validate_data_dir(data_dir, force)
    if real is None:
        die("config", f"invalid or non-empty restore data-dir: {data_dir}")
    data_dir = real
    shutil.rmtree(data_dir, ignore_errors=True)
    os.makedirs(os.path.join(data_dir, "data"), exist_ok=True)
    os.makedirs(os.path.join(data_dir, "key"), exist_ok=True)

    stage_rel = cfg.need("BEECODEAI_BACKUP_STAGE_DIR").lstrip("/")
    deploy_env = cfg.need("BEECODEAI_BACKUP_DEPLOY_ENV")

    _restic_restore(
        cfg, "BEECODEAI_BACKUP_RESTIC_REPOSITORY", "BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE",
        data_snap, os.path.join(data_dir, "data"), "restore_failed",
    )
    restored_stage = os.path.join(data_dir, "data", stage_rel)
    dump = os.path.join(restored_stage, "db.dump")
    if not os.path.isfile(dump):
        die("restore_failed", f"restored dump missing: {dump}")

    _restic_restore(
        cfg, "BEECODEAI_BACKUP_KEY_REPOSITORY", "BEECODEAI_BACKUP_KEY_PASSWORD_FILE",
        key_snap, os.path.join(data_dir, "key"), "restore_failed",
    )
    restored_env = os.path.join(data_dir, "key") + deploy_env
    if not os.path.isfile(restored_env) or not os.access(restored_env, os.R_OK):
        die("restore_failed", f"restored deploy.env missing: {restored_env}")

    env = parse_env_file(restored_env)
    server_build_id = env.get("SERVER_BUILD_ID") or die("unknown", "restored deploy.env missing SERVER_BUILD_ID")
    secret_key = env.get("SECRET_KEY") or die("unknown", "restored deploy.env missing SECRET_KEY")
    db_password = env.get("DB_PASSWORD") or die("unknown", "restored deploy.env missing DB_PASSWORD")

    image = _pg_image(cfg)
    net = f"beecodeai-{code}-iso"
    pg = f"beecodeai-postgres-{code}"
    server = f"beecodeai-server-{code}"
    att_volume = f"beecodeai-{code}-server-attachments"
    pg_volume = f"beecodeai-{code}-pgdata"

    if subprocess.run(["docker", "network", "create", net], stdout=subprocess.DEVNULL).returncode != 0:
        die("restore_failed", "cannot create isolated network")
    if subprocess.run(["docker", "volume", "create", pg_volume], stdout=subprocess.DEVNULL).returncode != 0:
        die("restore_failed", "cannot create isolated pg volume")
    if subprocess.run(
        [
            "docker", "run", "-d", "--name", pg, "--network", net,
            "-e", "POSTGRES_USER=beecodeai",
            "-e", f"POSTGRES_PASSWORD={db_password}",
            "-e", "POSTGRES_DB=beecodeai",
            "-v", f"{pg_volume}:/var/lib/postgresql/data",
            image,
        ],
        stdout=subprocess.DEVNULL,
    ).returncode != 0:
        die("restore_failed", "cannot start isolated postgres")
    if not iso_wait_pg(pg):
        die("restore_failed", "isolated postgres did not become ready")

    with open(dump, "rb") as handle:
        result = subprocess.run(
            ["docker", "exec", "-i", pg, "pg_restore", "-U", "beecodeai", "-d", "beecodeai",
             "--no-owner", "--no-acl"],
            stdin=handle,
        )
    if result.returncode != 0:
        die("restore_failed", "pg_restore failed")

    if subprocess.run(["docker", "volume", "create", att_volume], stdout=subprocess.DEVNULL).returncode != 0:
        die("restore_failed", "cannot create isolated attachments volume")
    restored_attachments = os.path.join(restored_stage, "attachments")
    if os.path.isdir(restored_attachments):
        if subprocess.run(
            [
                "docker", "run", "--rm",
                "-v", f"{att_volume}:/dst",
                "-v", f"{restored_attachments}:/src:ro",
                image, "sh", "-c", "cp -a /src/. /dst/",
            ],
            stdout=subprocess.DEVNULL,
        ).returncode != 0:
            die("restore_failed", "attachments restore failed")

    return RestoreState(
        code=code, data_dir=data_dir, stage=restored_stage, env_path=restored_env, env=env,
        server_build_id=server_build_id, net=net, pg=pg, server=server,
        attachments_volume=att_volume, pg_volume=pg_volume, port="",
        dump=dump, attachments=restored_attachments,
        manifest=os.path.join(restored_stage, "MANIFEST.json"),
    )


def restore_server(cfg: Config, state: RestoreState, code: str, port: str) -> None:
    artifacts = cfg.get("BEECODEAI_BACKUP_SERVER_ARTIFACTS_DIR")
    if not artifacts:
        artifacts = os.path.join(cfg.need("BEECODEAI_BACKUP_DEPLOY_DIR"), "server-artifacts")
    if not os.path.isdir(artifacts):
        die("restore_failed", f"server artifacts dir missing: {artifacts}")
    env = state.env
    db_password = env.get("DB_PASSWORD", "")
    secret_key = env.get("SECRET_KEY", "")
    bootstrap_code = env.get("BOOTSTRAP_CODE", "")
    result = subprocess.run(
        [
            "docker", "run", "-d", "--name", state.server, "--network", state.net,
            "-e", f"BEECODEAI_SERVER_DATABASE_URL=postgresql://beecodeai:{db_password}@{state.pg}:5432/beecodeai",
            "-e", f"BEECODEAI_SERVER_PUBLIC_URL=http://127.0.0.1:{port}",
            "-e", f"BEECODEAI_SERVER_INTERNAL_URL=http://127.0.0.1:{port}",
            "-e", "BEECODEAI_SERVER_ATTACHMENT_DIR=/var/lib/beecodeai-server/attachments",
            "-e", "BEECODEAI_SERVER_ARTIFACTS_DIR=/var/lib/beecodeai-server/artifacts",
            "-e", f"BEECODEAI_SERVER_DEPLOYMENT={code}",
            "-e", f"BEECODEAI_SERVER_BOOTSTRAP_CODE={bootstrap_code}",
            "-e", f"BEECODEAI_SERVER_SECRET_KEY={secret_key}",
            "-p", f"127.0.0.1:{port}:{SERVER_INTERNAL_PORT}",
            "-v", f"{state.attachments_volume}:/var/lib/beecodeai-server/attachments",
            "-v", f"{artifacts}:/var/lib/beecodeai-server/artifacts:ro",
            f"beecodeai-server:{state.server_build_id}",
        ],
        stdout=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die("restore_failed", "cannot start isolated server")
    state.port = port


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="beecodeai-backup restore", add_help=True)
    parser.add_argument("--data-snapshot", default="latest")
    parser.add_argument("--key-snapshot", default="latest")
    parser.add_argument("--deployment", required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--target-port", required=True)
    parser.add_argument("--no-server", action="store_true")
    parser.add_argument("--force", action="store_true")
    return parser


def run(argv):
    args = _build_arg_parser().parse_args(argv)
    cfg = Config.load()
    if args.deployment == cfg.get("BEECODEAI_BACKUP_DEPLOYMENT"):
        print(f"refusing live deployment code: {args.deployment}", file=sys.stderr)
        return 2
    require_cmd("docker")
    require_cmd("restic")
    lock = JobLock(cfg)
    if not lock.acquire():
        print("another backup job is running", file=sys.stderr)
        return 3
    usb = Usb(cfg)
    try:
        if not usb.mount():
            die("mount_error", "USB mount failed or sentinel missing")
        state = restore_data(cfg, args.deployment, args.data_dir, args.data_snapshot, args.key_snapshot, args.force)
        if not args.no_server:
            restore_server(cfg, state, args.deployment, args.target_port)
            if not iso_wait_health(args.target_port):
                die("smoke_failed", "isolated server did not become healthy")
        log(f"restore ok: deployment={args.deployment} data-dir={args.data_dir} pg={state.pg} server={state.server} port={args.target_port}")
        return 0
    except EngineError as exc:
        log(f"ERROR[{exc.code}]: {exc}")
        return 1
    finally:
        if lock.held:
            usb.umount()
            lock.release()
