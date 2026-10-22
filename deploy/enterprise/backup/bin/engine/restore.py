"""Isolated restore: single repo -> throwaway PG/attachments/server (+ Gitea data)."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field

from . import gitea
from .core import (
    DEFAULT_PG_IMAGE,
    Config,
    EngineError,
    JobLock,
    Usb,
    default_lock_file,
    die,
    http_post_json,
    log,
    parse_env_file,
    require_cmd,
    usb_lock_path,
)

SERVER_INTERNAL_PORT = 9630
BACKUP_TREE = "/var/lib/beecodeai-backup/"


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
    gitea_dump: str = ""
    gitea_etc: str = ""
    gitea_repos: str = ""
    gitea_database: gitea.Database | None = field(default=None)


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
        [
            "docker", "rm", "-f",
            f"beecodeai-server-{code}",
            f"beecodeai-postgres-{code}",
            f"beecodeai-gitea-{code}",
        ],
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


def _restic_restore(cfg: Config, snapshot: str, target: str, code: str) -> None:
    env = dict(
        os.environ,
        RESTIC_REPOSITORY=cfg.need("BEECODEAI_BACKUP_RESTIC_REPOSITORY"),
        RESTIC_PASSWORD_FILE=cfg.need("BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
    )
    result = subprocess.run(
        ["restic", "restore", snapshot, "--target", target],
        env=env, stdout=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die(code, "restic 恢复失败")


def restore_data(cfg: Config, code: str, data_dir: str, data_snap: str, force: bool) -> RestoreState:
    real = validate_data_dir(data_dir, force)
    if real is None:
        die("config", f"恢复目录非法或非空：{data_dir}")
    data_dir = real
    shutil.rmtree(data_dir, ignore_errors=True)
    os.makedirs(os.path.join(data_dir, "data"), exist_ok=True)

    stage_rel = cfg.need("BEECODEAI_BACKUP_STAGE_DIR").lstrip("/")

    # data_snap is normally the bare "latest" keyword. restic resolves bare
    # latest to the globally newest snapshot (no --host/--path filter), so it is
    # NOT affected by the per-host+path grouping of `snapshots --latest N` (see
    # the dataSnapshotId fix). Do not add --host/--path here: with a filter,
    # latest would pick the newest per host/path instead, which is a different
    # snapshot.
    _restic_restore(cfg, data_snap, os.path.join(data_dir, "data"), "restore_failed")
    restored_stage = os.path.join(data_dir, "data", stage_rel)
    dump = os.path.join(restored_stage, "db.dump")
    if not os.path.isfile(dump):
        die("restore_failed", f"恢复结果缺少 dump：{dump}")
    # Always read the snapshot's copy: the config path points at the live host
    # deploy.env, which does not exist on a new machine and must not override
    # the SERVER_BUILD_ID/SECRET_KEY/DB_PASSWORD captured in the snapshot.
    restored_env = os.path.join(restored_stage, "deploy.env")
    if not os.path.isfile(restored_env) or not os.access(restored_env, os.R_OK):
        die("restore_failed", f"恢复结果缺少 deploy.env：{restored_env}")

    env = parse_env_file(restored_env)
    server_build_id = env.get("SERVER_BUILD_ID") or die("unknown", "恢复出的 deploy.env 缺少 SERVER_BUILD_ID")
    secret_key = env.get("SECRET_KEY") or die("unknown", "恢复出的 deploy.env 缺少 SECRET_KEY")
    db_password = env.get("DB_PASSWORD") or die("unknown", "恢复出的 deploy.env 缺少 DB_PASSWORD")

    image = _pg_image(cfg)
    net = f"beecodeai-{code}-iso"
    pg = f"beecodeai-postgres-{code}"
    server = f"beecodeai-server-{code}"
    att_volume = f"beecodeai-{code}-server-attachments"
    pg_volume = f"beecodeai-{code}-pgdata"

    if subprocess.run(["docker", "network", "create", net], stdout=subprocess.DEVNULL).returncode != 0:
        die("restore_failed", "无法创建隔离网络")
    if subprocess.run(["docker", "volume", "create", pg_volume], stdout=subprocess.DEVNULL).returncode != 0:
        die("restore_failed", "无法创建隔离数据库卷")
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
        die("restore_failed", "无法启动隔离 PostgreSQL")
    if not iso_wait_pg(pg):
        die("restore_failed", "隔离 PostgreSQL 未就绪")

    with open(dump, "rb") as handle:
        result = subprocess.run(
            ["docker", "exec", "-i", pg, "pg_restore", "-U", "beecodeai", "-d", "beecodeai",
             "--no-owner", "--no-acl"],
            stdin=handle,
        )
    if result.returncode != 0:
        die("restore_failed", "pg_restore 执行失败")

    gitea_dump = os.path.join(restored_stage, "gitea-db.dump")
    gitea_etc = os.path.join(restored_stage, "gitea-etc")
    gitea_repos = os.path.join(restored_stage, "gitea", "git", "repositories")
    restored_gitea_dump = ""
    gitea_database = None
    if os.path.isfile(gitea_dump):
        gitea_database = gitea.read_database(os.path.join(gitea_etc, "app.ini"))
        gitea.ensure_role_database(pg, gitea_database)
        gitea.restore_database(pg, gitea_database, gitea_dump)
        restored_gitea_dump = gitea_dump

    if subprocess.run(["docker", "volume", "create", att_volume], stdout=subprocess.DEVNULL).returncode != 0:
        die("restore_failed", "无法创建隔离附件卷")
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
            die("restore_failed", "附件恢复失败")

    return RestoreState(
        code=code, data_dir=data_dir, stage=restored_stage, env_path=restored_env, env=env,
        server_build_id=server_build_id, net=net, pg=pg, server=server,
        attachments_volume=att_volume, pg_volume=pg_volume, port="",
        dump=dump, attachments=restored_attachments,
        manifest=os.path.join(restored_stage, "MANIFEST.json"),
        gitea_dump=restored_gitea_dump, gitea_etc=gitea_etc, gitea_repos=gitea_repos,
        gitea_database=gitea_database,
    )


def _container_host_port(container: str) -> str:
    """Read back the ephemeral host port Docker assigned to the container."""
    result = subprocess.run(
        ["docker", "port", container, f"{SERVER_INTERNAL_PORT}/tcp"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return ""
    lines = (result.stdout or b"").decode().strip().splitlines()
    if not lines:
        return ""
    return lines[0].rsplit(":", 1)[-1]


def restore_server(cfg: Config, state: RestoreState, code: str, port: str) -> None:
    artifacts = cfg.get("BEECODEAI_BACKUP_SERVER_ARTIFACTS_DIR")
    if not artifacts:
        artifacts = os.path.join(cfg.need("BEECODEAI_BACKUP_DEPLOY_DIR"), "server-artifacts")
    if not os.path.isdir(artifacts):
        die("restore_failed", f"离线制品目录缺失：{artifacts}")
    env = state.env
    db_password = env.get("DB_PASSWORD", "")
    secret_key = env.get("SECRET_KEY", "")
    bootstrap_code = env.get("BOOTSTRAP_CODE", "")
    # Empty port -> let Docker pick a free host port (drill); explicit port for manual restore.
    publish = f"127.0.0.1:{port}:{SERVER_INTERNAL_PORT}" if port else f"127.0.0.1::{SERVER_INTERNAL_PORT}"
    result = subprocess.run(
        [
            "docker", "run", "-d", "--name", state.server, "--network", state.net,
            "-e", f"BEECODEAI_SERVER_DATABASE_URL=postgresql://beecodeai:{db_password}@{state.pg}:5432/beecodeai",
            "-e", f"BEECODEAI_SERVER_PUBLIC_URL=http://127.0.0.1:{port or SERVER_INTERNAL_PORT}",
            "-e", f"BEECODEAI_SERVER_INTERNAL_URL=http://127.0.0.1:{port or SERVER_INTERNAL_PORT}",
            "-e", "BEECODEAI_SERVER_ATTACHMENT_DIR=/var/lib/beecodeai-server/attachments",
            "-e", "BEECODEAI_SERVER_ARTIFACTS_DIR=/var/lib/beecodeai-server/artifacts",
            "-e", f"BEECODEAI_SERVER_DEPLOYMENT={code}",
            "-e", f"BEECODEAI_SERVER_BOOTSTRAP_CODE={bootstrap_code}",
            "-e", f"BEECODEAI_SERVER_SECRET_KEY={secret_key}",
            "-p", publish,
            "-v", f"{state.attachments_volume}:/var/lib/beecodeai-server/attachments",
            "-v", f"{artifacts}:/var/lib/beecodeai-server/artifacts:ro",
            f"beecodeai-server:{state.server_build_id}",
        ],
        stdout=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die("restore_failed", "无法启动隔离 Server")
    if not port:
        port = _container_host_port(state.server)
        if not port:
            die("restore_failed", "无法获取隔离 Server 的映射端口")
    state.port = port


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="beecodeai-backup restore", add_help=True)
    parser.add_argument("--data-snapshot", default="latest")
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
    deployment = cfg.get("BEECODEAI_BACKUP_DEPLOYMENT") or ""
    lock = JobLock(cfg.get("BEECODEAI_BACKUP_LOCK_FILE") or default_lock_file(deployment))
    usb_lock = JobLock(usb_lock_path(cfg))
    if not lock.acquire():
        print("another backup job is running", file=sys.stderr)
        return 3
    usb = Usb(cfg)
    try:
        if not usb_lock.acquire(blocking=True):
            die("mount_error", f"无法获取备份盘锁：{usb_lock.path}")
        if not usb.mount():
            die("mount_error", "备份盘挂载失败或哨兵缺失")
        state = restore_data(cfg, args.deployment, args.data_dir, args.data_snapshot, args.force)
        if not args.no_server:
            restore_server(cfg, state, args.deployment, args.target_port)
            if not iso_wait_health(args.target_port):
                die("smoke_failed", "恢复后隔离 Server 未通过健康检查")
        log(f"restore ok: deployment={args.deployment} data-dir={args.data_dir} pg={state.pg} server={state.server} port={args.target_port}")
        return 0
    except EngineError as exc:
        log(f"ERROR[{exc.code}]: {exc}")
        return 1
    finally:
        if lock.held:
            usb.umount()
        if usb_lock.held:
            usb_lock.release()
        if lock.held:
            lock.release()
