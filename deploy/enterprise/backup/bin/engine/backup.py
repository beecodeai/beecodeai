"""Backup command: Server DB + attachments + deploy.env + Gitea -> one restic repo."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import traceback

from . import gitea
from .core import (
    DEFAULT_PG_IMAGE,
    RESULT_SUCCESS,
    RESULT_SKIPPED,
    Config,
    EngineError,
    Interrupted,
    Run,
    Usb,
    count_regular_files,
    die,
    du_sb,
    iso_now,
    log,
    pg_version_from_image,
    require_cmd,
    sha256_file,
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
            die("config", f"未知参数：{arg}")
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
        die("unknown", "无法读取数据库表行数")
    return (result.stdout or b"").decode("utf-8", "replace").strip()


def parse_backup_snapshot_id(output: bytes) -> str:
    """Short id of the snapshot this run just created.

    restic backup --json prints a final summary object carrying the full
    snapshot_id. Reading it from that object avoids restic snapshots --latest,
    whose "latest N" is per host+path group: an upgraded deployment has both the
    old and the new stage path, so [0] could be a stale snapshot.
    """
    snapshot_id = ""
    for raw in (output or b"").decode("utf-8", "replace").splitlines():
        line = raw.strip()
        if not line.startswith("{"):
            continue
        try:
            parsed = json.loads(line)
        except ValueError:
            continue
        if isinstance(parsed, dict) and isinstance(parsed.get("snapshot_id"), str):
            snapshot_id = parsed["snapshot_id"]
    return snapshot_id[:8]


def restic_backup_data(cfg: Config, stage: str, deployment: str) -> str:
    """Back up the stage dir to the single repo; return this run's short snapshot id."""
    env = dict(
        os.environ,
        RESTIC_REPOSITORY=cfg.need("BEECODEAI_BACKUP_RESTIC_REPOSITORY"),
        RESTIC_PASSWORD_FILE=cfg.need("BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
    )
    result = subprocess.run(
        ["restic", "backup", stage, "--tag", f"deployment={deployment}", "--json"],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die("restic_failed", "写入备份仓失败")
    snapshot_id = parse_backup_snapshot_id(result.stdout)
    if not snapshot_id:
        log("warning: cannot read snapshot id from restic backup output")
    return snapshot_id


def stage_deploy_env(cfg: Config, stage: str) -> dict:
    source = cfg.need("BEECODEAI_BACKUP_DEPLOY_ENV")
    if not os.path.isfile(source) or not os.access(source, os.R_OK):
        die("config", f"deploy.env 不可读：{source}")
    destination = os.path.join(stage, "deploy.env")
    try:
        shutil.copyfile(source, destination)
    except OSError as exc:
        die("config", f"复制 deploy.env 失败：{exc}")
    os.chmod(destination, 0o600)
    return {
        "file": "deploy.env",
        "bytes": os.path.getsize(destination),
        "sha256": sha256_file(destination),
    }


def snapshot_gitea(cfg: Config, plan, stage: str, pg_container: str, deployment: str):
    """Stop Gitea, stage dump + repos + instance files, start it again (health-gated).

    An instance that is active while dumping is stopped first; afterwards it is
    started only if it was running when the run began (or an operator started it
    during the Server dump). An instance already stopped at run start stays
    stopped and no recovery marker is written.
    """
    marker = gitea.marker_path(cfg, deployment)
    repos_dst = os.path.join(stage, "gitea", "git", "repositories")
    etc_dst = os.path.join(stage, "gitea-etc")
    dump_path = os.path.join(stage, "gitea-db.dump")
    tmp_dump = dump_path + ".tmp"
    os.makedirs(repos_dst, exist_ok=True)
    os.makedirs(etc_dst, mode=0o700, exist_ok=True)

    # Consistency needs the instance stopped while dumping; the start afterwards
    # only restores the state observed at run start (plus an instance an operator
    # started during the Server dump).
    active_now = gitea.is_active(plan.container)
    was_running = plan.was_running or active_now
    if was_running:
        gitea.write_marker(marker, plan.container)
    try:
        if active_now:
            gitea.stop_instance(plan.container)
        gitea.dump_database(pg_container, plan.database, tmp_dump)
        os.replace(tmp_dump, dump_path)
        os.chmod(dump_path, 0o600)
        gitea.copy_repositories(plan, repos_dst)
        gitea.copy_instance_files(plan, etc_dst)
        source_version = gitea.server_version(pg_container, plan.database)
    finally:
        if was_running:
            gitea.resume_instance(plan.container, marker)

    etc_files = gitea.list_files(etc_dst)
    dump_bytes = os.path.getsize(dump_path)
    repos_bytes = du_sb(repos_dst) or 0
    section = {
        "present": True,
        "container": plan.container,
        "wasRunning": was_running,
        "repos": {
            "files": count_regular_files(repos_dst),
            "bytes": repos_bytes,
            "count": gitea.count_bare_repos(repos_dst),
        },
        "db": {
            "file": "gitea-db.dump",
            "bytes": dump_bytes,
            "sha256": sha256_file(dump_path),
            "sourceVersion": source_version,
            "drillTargetVersion": pg_version_from_image(
                cfg.get("RESTORE_PG_IMAGE", DEFAULT_PG_IMAGE)
            ),
        },
        "etc": {
            "files": len(etc_files),
            "bytes": du_sb(etc_dst) or 0,
            "filesSha256": {
                name: sha256_file(os.path.join(etc_dst, name)) for name in etc_files
            },
        },
    }
    return section, repos_bytes + dump_bytes


def run(argv):
    cfg = Config.load(strict=False)
    record = Run("backup", cfg)
    usb = Usb(cfg)
    stage = None
    keep_stage = False

    try:
        dry_run, keep_stage = parse_args(argv)
    except EngineError as exc:
        # Argument errors cannot be trusted as dry-run; record the failure.
        record.start_status(dry_run=False)
        record.fail(exc.code, str(exc))
        log(f"ERROR[{exc.code}]: {exc}")
        record.finalize()
        return 1
    record.start_status(dry_run=dry_run)

    exit_code = 0
    try:
        if cfg.error:
            die("config", cfg.error)
        require_cmd("docker")
        require_cmd("restic")
        record.phase("preflight")
        record.deployment = cfg.need("BEECODEAI_BACKUP_DEPLOYMENT")
        stage = cfg.need("BEECODEAI_BACKUP_STAGE_DIR")
        if not stage.startswith("/var/lib/beecodeai-backup/"):
            die("config", f"拒绝使用异常暂存目录：{stage}")
        pg_container = cfg.need("BEECODEAI_BACKUP_PG_CONTAINER")
        server_container = cfg.need("BEECODEAI_BACKUP_SERVER_CONTAINER")
        # Resolve Gitea before touching locks or the disk: a configured but
        # missing container must fail this run instead of silently skipping it.
        gitea_plan = gitea.plan(cfg, record.deployment)

        # A skipped run must not touch resources the lock holder is using.
        if not record.lock.acquire():
            record.result = RESULT_SKIPPED
            record.error_code = "locked"
            record.error_message = "已有其他备份任务在运行，本次跳过"
            return 0
        if not record.usb_lock.acquire(blocking=True):
            die("mount_error", f"无法获取备份盘锁：{record.usb_lock.path}")

        # 1) preflight + window mount
        result = subprocess.run(
            ["docker", "inspect", "-f", "{{.State.Health.Status}}", pg_container],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        if result.returncode != 0 or (result.stdout or b"").decode().strip() != "healthy":
            die("pg_unhealthy", f"数据库容器未就绪：{pg_container}")
        if not usb.mount():
            die("mount_error", "备份盘挂载失败或哨兵缺失")

        result = subprocess.run(
            ["docker", "inspect", "-f", "{{.Config.Image}}", server_container],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        image = (result.stdout or b"").decode().strip() if result.returncode == 0 else ""
        record.server_build_id = image.rsplit(":", 1)[1] if ":" in image else ""

        # 2) pg_dump with row-count consistency retry
        record.phase("db_dump")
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
                die("dump_failed", "pg_dump 执行失败")
            if os.path.getsize(tmp_dump) == 0:
                die("dump_failed", "pg_dump 输出为空文件")
            after = count_tables(cfg)
            if before == after:
                tables_json = after
                break
            if attempt >= 3:
                log("数据库行数在 3 次导出尝试中持续变化；采用最后一次结果")
                tables_json = after
                break
            log(f"导出期间数据库行数变化（第 {attempt} 次），重试")
        dump_path = os.path.join(stage, "db.dump")
        os.replace(tmp_dump, dump_path)
        os.chmod(dump_path, 0o600)
        record.db_dump_bytes = os.path.getsize(dump_path)

        # 3) attachments: snapshot the source list first, then copy, then verify
        record.phase("attachments")
        attachments_dir = os.path.join(stage, "attachments")
        os.makedirs(attachments_dir, exist_ok=True)
        source_list = os.path.join(stage, "attachments.source.list")
        listing = subprocess.run(
            ["docker", "exec", server_container, "sh", "-c", _ATTACHMENTS_LIST_CMD],
            stdout=subprocess.PIPE,
        )
        if listing.returncode != 0:
            die("attachments_failed", "无法列出源附件")
        with open(source_list, "wb") as handle:
            handle.write(listing.stdout or b"")
        copy = subprocess.run(
            ["docker", "cp", f"{server_container}:{_ATTACHMENTS_DIR}/.", attachments_dir + "/"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if copy.returncode != 0:
            die("attachments_failed", "附件复制失败")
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
                        die("attachments_failed", f"备份中附件缺失或大小不符：{rel}")
        os.chmod(attachments_dir, 0o700)
        for dirpath, _dirnames, filenames in os.walk(attachments_dir):
            for name in filenames:
                try:
                    os.chmod(os.path.join(dirpath, name), 0o600)
                except OSError:
                    pass
        record.attachments_bytes = du_sb(attachments_dir) or 0
        attachment_files = count_regular_files(attachments_dir)

        # 4) Gitea: stop -> dump + copy -> start + health. The Server dump and
        # attachments above stay outside the stop window.
        gitea_section = {"present": False}
        if gitea_plan is not None:
            record.phase("gitea")
            gitea_section, gitea_bytes = snapshot_gitea(
                cfg, gitea_plan, stage, pg_container, record.deployment
            )
            record.gitea_bytes = gitea_bytes

        # 5) deploy.env + manifest
        record.phase("manifest")
        deploy_env_section = stage_deploy_env(cfg, stage)
        db_sha = sha256_file(dump_path)
        manifest = {
            "schema": 1,
            "deployment": record.deployment,
            "createdAt": iso_now(),
            "serverBuildId": record.server_build_id,
            "db": {"file": "db.dump", "bytes": record.db_dump_bytes, "sha256": db_sha},
            "attachments": {"files": attachment_files, "bytes": record.attachments_bytes},
            "deployEnv": deploy_env_section,
            "gitea": gitea_section,
            "tables": json.loads(tables_json) if tables_json else {},
        }
        manifest_path = os.path.join(stage, "MANIFEST.json")
        with open(manifest_path, "w", encoding="utf-8") as handle:
            json.dump(manifest, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.chmod(manifest_path, 0o600)

        if dry_run:
            log(
                f"dry-run ok: db={record.db_dump_bytes} "
                f"attachments={record.attachments_bytes} files={attachment_files} "
                f"gitea={record.gitea_bytes} present={gitea_section.get('present')}"
            )
            return 0

        # 6) single restic repo
        record.phase("data_repo")
        data_env = dict(
            os.environ,
            RESTIC_REPOSITORY=cfg.need("BEECODEAI_BACKUP_RESTIC_REPOSITORY"),
            RESTIC_PASSWORD_FILE=cfg.need("BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"),
        )
        record.data_snapshot_id = restic_backup_data(cfg, stage, record.deployment)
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
            die("restic_failed", "备份仓 forget/prune 失败")

        record.repo_total_bytes = du_sb(cfg.need("BEECODEAI_BACKUP_USB_MOUNT")) or 0
        record.result = RESULT_SUCCESS
        record.error_code = ""
        record.error_message = ""
        log(
            f"backup ok: snapshot={record.data_snapshot_id} db={record.db_dump_bytes} "
            f"attachments={record.attachments_bytes} files={attachment_files} "
            f"gitea={record.gitea_bytes}"
        )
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
        if record.lock.held and stage and not keep_stage:
            shutil.rmtree(stage, ignore_errors=True)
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
