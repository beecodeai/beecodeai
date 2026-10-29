"""Gitea sub-system backup primitives.

Gitea is a subsystem of BeeCodeAI: the git repositories are the only data that
cannot be rebuilt, while the PostgreSQL database carries the platform state
(users, repository rows, PR records, tokens) that must stay consistent with
those repositories. A backup therefore stops the instance, dumps the gitea
database and copies the data files, then starts it again and waits for
`/api/healthz`.

Gitea is selected by the package-local config/components/gitea/gitea.output.env (or an
explicit container override). Gitea backed by an external PostgreSQL is out
of scope for its database: that dump is the customer's DBA responsibility.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
from dataclasses import dataclass

from .core import (
    Config,
    JobLock,
    default_lock_file,
    default_status_dir,
    die,
    iso_now,
    log,
    parse_env_file,
)

GITEA_IMAGE = "gitea/gitea:1.27.3"
GITEA_INTERNAL_PORT = 3000
HEALTH_TIMEOUT_SECONDS = 90
MARKER_NAME = "gitea-stopped"
REPOS_DIR_IN_CONTAINER = "/data/git/repositories"


@dataclass
class Database:
    name: str
    user: str
    password: str


@dataclass
class Plan:
    """What to back up for the Gitea container of one deployment."""

    container: str
    data_dir: str
    app_ini: str
    database: Database
    was_running: bool


def select_container(cfg: Config, deployment: str) -> str:
    """Explicit override first, then package-local Gitea endpoint, else no Gitea."""
    explicit = cfg.get("BEECODEAI_BACKUP_GITEA_CONTAINER")
    if explicit:
        return explicit
    env_path = cfg.get("BEECODEAI_BACKUP_DEPLOY_ENV")
    if env_path and deployment:
        endpoint = os.path.join(os.path.dirname(env_path), "components", "gitea", "gitea.output.env")
        if os.path.isfile(endpoint):
            return f"beecodeai-gitea-{deployment}"
    return ""


def _deploy_env(cfg: Config) -> dict:
    path = cfg.get("BEECODEAI_BACKUP_DEPLOY_ENV")
    if not path or not os.path.isfile(path):
        return {}
    try:
        return parse_env_file(path)
    except OSError:
        return {}


def plan(cfg: Config, deployment: str):
    container = select_container(cfg, deployment)
    if not container:
        return None
    was_running, data_dir = _inspect_container(container)
    app_ini = os.path.join(data_dir, "gitea", "conf", "app.ini")
    repositories = os.path.join(data_dir, "git", "repositories")
    if not os.path.isdir(repositories):
        die("config", f"Gitea 仓库目录不存在：{repositories}")
    return Plan(
        container=container,
        data_dir=data_dir,
        app_ini=app_ini,
        database=read_database(app_ini),
        was_running=was_running,
    )


def _inspect_container(container: str):
    """Return (running, host /data bind source); fail loud when unusable."""
    result = subprocess.run(
        [
            "docker", "inspect", "-f",
            '{{.State.Running}}|{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}',
            container,
        ],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die("gitea_missing", f"Gitea 容器不存在：{container}")
    running_text, _, source = (result.stdout or b"").decode("utf-8", "replace").partition("|")
    source = source.strip()
    if not source or not os.path.isdir(source):
        die("config", f"Gitea 容器的 /data 不是宿主绑定挂载：{container}")
    return running_text.strip() == "true", source


def read_database(app_ini: str) -> Database:
    values = _ini_section(app_ini, "database")
    db_type = (values.get("DB_TYPE") or "").strip().lower()
    if db_type != "postgres":
        die("config", f"Gitea 数据库不是 PostgreSQL（DB_TYPE={db_type or '空'}）：{app_ini}")
    name = (values.get("NAME") or "").strip()
    user = (values.get("USER") or "").strip()
    if not name or not user:
        die("config", f"Gitea app.ini 缺少数据库 NAME/USER：{app_ini}")
    return Database(name=name, user=user, password=(values.get("PASSWD") or "").strip())


def _ini_section(path: str, section: str) -> dict:
    values = {}
    current = ""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for raw in handle:
                line = raw.strip()
                if not line or line[0] in "#;":
                    continue
                if line.startswith("[") and line.endswith("]"):
                    current = line[1:-1].strip()
                    continue
                if current != section:
                    continue
                key, sep, value = line.partition("=")
                if not sep:
                    continue
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                    value = value[1:-1]
                values[key.strip()] = value
    except OSError as exc:
        die("config", f"无法读取 Gitea 配置：{path}（{exc}）")
    return values


def marker_path(cfg: Config, deployment: str) -> str:
    """Persistent marker: survives a power loss during the backup stop window."""
    status_dir = cfg.get("BEECODEAI_BACKUP_STATUS_DIR") or default_status_dir(deployment)
    return os.path.join(status_dir, "state", MARKER_NAME)


def write_marker(path: str, container: str) -> None:
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    document = {"container": container, "stoppedAt": iso_now()}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(document, handle, ensure_ascii=False)
        handle.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def read_marker(path: str):
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, ValueError) as exc:
        die("unknown", f"Gitea 恢复标记损坏：{path}（{exc}）")
    if not isinstance(document, dict) or not document.get("container"):
        die("unknown", f"Gitea 恢复标记缺少容器名：{path}")
    return document


def clear_marker(path: str) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def _container_status(container: str):
    result = subprocess.run(
        ["docker", "inspect", "-f", "{{.State.Status}}", container],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return None
    return (result.stdout or b"").decode("utf-8", "replace").strip()


def is_active(container: str) -> bool:
    """True when writes may be in flight and the instance must be stopped first."""
    return _container_status(container) in ("running", "restarting")


def stop_instance(container: str) -> None:
    result = subprocess.run(
        ["docker", "stop", "-t", "60", container],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    if result.returncode != 0:
        die("gitea_stop_failed", f"停止 Gitea 失败：{container}")


def resume_instance(container: str, marker: str) -> None:
    """Start Gitea if it is down and wait for health; only then clear the marker."""
    status = _container_status(container)
    if status is None:
        die("gitea_missing", f"Gitea 容器不存在：{container}")
    if status == "dead":
        die("gitea_start_failed", f"Gitea 容器处于 dead 状态：{container}")
    if status in ("exited", "created"):
        result = subprocess.run(
            ["docker", "start", container],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        if result.returncode != 0 and _container_status(container) not in ("running", "restarting"):
            die("gitea_start_failed", f"启动 Gitea 失败：{container}")
    if not wait_health(container):
        die("gitea_unhealthy", f"Gitea 未通过健康检查：{container}")
    clear_marker(marker)


def resume_from_marker(cfg: Config) -> bool:
    """Command body for resume-gitea; no marker means nothing to do.

    The deployment lock is mandatory: a second scheduled run that skipped on
    the lock must not restart Gitea while the lock holder is still copying the
    repositories. In that case the marker is left for the holder's finally
    block (or the next boot) to consume.
    """
    deployment = cfg.get("BEECODEAI_BACKUP_DEPLOYMENT") or ""
    if not deployment:
        die("config", "BEECODEAI_BACKUP_DEPLOYMENT：缺少必需配置")
    lock = JobLock(
        cfg.get("BEECODEAI_BACKUP_LOCK_FILE") or default_lock_file(deployment)
    )
    if not lock.acquire():
        log("another backup job is running; keeping the Gitea recovery marker")
        return False
    try:
        marker = marker_path(cfg, deployment)
        document = read_marker(marker)
        if document is None:
            return False
        container = document["container"]
        log(f"resuming Gitea after an interrupted backup: {container}")
        resume_instance(container, marker)
        log("Gitea is healthy; recovery marker cleared")
        return True
    finally:
        lock.release()


def host_port(container: str) -> str:
    result = subprocess.run(
        ["docker", "port", container, f"{GITEA_INTERNAL_PORT}/tcp"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return ""
    text = (result.stdout or b"").decode("utf-8", "replace")
    lines = [line.strip() for line in text.splitlines()]
    lines = [line for line in lines if ":" in line]
    if not lines:
        return ""
    chosen = next((line for line in lines if line.startswith("0.0.0.0:")), lines[0])
    return chosen.rsplit(":", 1)[-1]


def wait_health(container: str, timeout: int = HEALTH_TIMEOUT_SECONDS) -> bool:
    deadline = time.monotonic() + timeout
    port = ""
    while time.monotonic() < deadline:
        if not port:
            port = host_port(container)
        if port and _healthy(port):
            return True
        time.sleep(1)
    return False


def _healthy(port: str) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/healthz", timeout=2.0) as response:
            return 200 <= response.status < 300
    except Exception:
        return False


def copy_repositories(plan: Plan, destination: str) -> None:
    source = os.path.join(plan.data_dir, "git", "repositories")
    os.makedirs(destination, exist_ok=True)
    result = subprocess.run(["cp", "-a", source + "/.", destination + "/"])
    if result.returncode != 0:
        die("gitea_copy_failed", "复制 Gitea 仓库失败")


def copy_instance_files(plan: Plan, destination: str) -> None:
    os.makedirs(destination, mode=0o700, exist_ok=True)
    try:
        shutil.copy2(plan.app_ini, os.path.join(destination, "app.ini"))
        jwt = os.path.join(plan.data_dir, "gitea", "jwt")
        if os.path.isdir(jwt):
            shutil.copytree(jwt, os.path.join(destination, "jwt"), symlinks=True)
        ssh = os.path.join(plan.data_dir, "ssh")
        if os.path.isdir(ssh):
            shutil.copytree(ssh, os.path.join(destination, "ssh"), symlinks=True)
        admin = os.path.join(plan.data_dir, "admin-password")
        if os.path.isfile(admin):
            shutil.copy2(admin, os.path.join(destination, "admin-password"))
    except OSError as exc:
        die("gitea_copy_failed", f"复制 Gitea 实例文件失败：{exc}")


def count_bare_repos(root: str) -> int:
    """Count <owner>/<repo>.git directories without following symlinks."""
    count = 0
    try:
        owners = list(os.scandir(root))
    except OSError:
        return 0
    for owner in owners:
        if not owner.is_dir(follow_symlinks=False):
            continue
        try:
            entries = list(os.scandir(owner.path))
        except OSError:
            continue
        for entry in entries:
            if entry.is_dir(follow_symlinks=False) and entry.name.endswith(".git"):
                count += 1
    return count


def list_files(root: str) -> list:
    files = []
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        for name in filenames:
            path = os.path.join(dirpath, name)
            if os.path.isfile(path) and not os.path.islink(path):
                files.append(os.path.relpath(path, root).replace(os.sep, "/"))
    files.sort()
    return files


# --- PostgreSQL side (runs a one-shot client inside the bundled PG container) ---

def dump_database(pg_container: str, database: Database, output_path: str) -> None:
    if _dump_once(pg_container, database, output_path, []):
        return
    passfile = _create_pgpass(pg_container, database)
    if not passfile:
        die("gitea_dump_failed", "pg_dump 执行失败（无法建立数据库凭据）")
    try:
        ok = _dump_once(pg_container, database, output_path, ["-e", f"PGPASSFILE={passfile}"])
    finally:
        _drop_pgpass(pg_container, passfile)
    if not ok:
        die("gitea_dump_failed", "pg_dump 执行失败")


def _dump_once(pg_container: str, database: Database, output_path: str, extra) -> bool:
    with open(output_path, "wb") as handle:
        result = subprocess.run(
            [
                "docker", "exec", *extra, pg_container,
                "pg_dump", "-Fc", "--no-owner", "--no-acl",
                "-U", database.user, "-d", database.name,
            ],
            stdout=handle, stderr=subprocess.DEVNULL,
        )
    return result.returncode == 0 and os.path.getsize(output_path) > 0


def server_version(pg_container: str, database: Database) -> str:
    version = _query_version(pg_container, database, [])
    if version:
        return version
    passfile = _create_pgpass(pg_container, database)
    if not passfile:
        return "unknown"
    try:
        return _query_version(pg_container, database, ["-e", f"PGPASSFILE={passfile}"]) or "unknown"
    finally:
        _drop_pgpass(pg_container, passfile)


def _query_version(pg_container: str, database: Database, extra) -> str:
    result = subprocess.run(
        [
            "docker", "exec", *extra, pg_container,
            "psql", "-U", database.user, "-d", database.name,
            "-Atqc", "show server_version",
        ],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return ""
    return (result.stdout or b"").decode("utf-8", "replace").strip()


def ensure_role_database(pg_container: str, database: Database) -> None:
    """Create the role/database a fresh PG needs before pg_restore."""
    role_sql = f"""
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = {_literal(database.user)}) THEN
    CREATE ROLE {_ident(database.user)} LOGIN PASSWORD {_literal(database.password)};
  ELSE
    ALTER ROLE {_ident(database.user)} LOGIN PASSWORD {_literal(database.password)};
  END IF;
END
$$;
"""
    statements = [role_sql]
    exists = _psql_scalar(
        pg_container,
        f"select 1 from pg_database where datname = {_literal(database.name)}",
    )
    if exists == "1":
        statements.append(f"ALTER DATABASE {_ident(database.name)} OWNER TO {_ident(database.user)};")
    else:
        statements.append(
            f"CREATE DATABASE {_ident(database.name)} OWNER {_ident(database.user)};"
        )
    _psql_stdin(pg_container, "\n".join(statements), code="gitea_restore_failed",
                message="创建 Gitea 数据库/角色失败")


def restore_database(pg_container: str, database: Database, dump_path: str) -> None:
    if _restore_once(pg_container, database, dump_path, []):
        return
    passfile = _create_pgpass(pg_container, database)
    if not passfile:
        die("gitea_restore_failed", "pg_restore 执行失败（无法建立数据库凭据）")
    try:
        ok = _restore_once(pg_container, database, dump_path, ["-e", f"PGPASSFILE={passfile}"])
    finally:
        _drop_pgpass(pg_container, passfile)
    if not ok:
        die("gitea_restore_failed", "pg_restore 执行失败")


def _restore_once(pg_container: str, database: Database, dump_path: str, extra) -> bool:
    with open(dump_path, "rb") as handle:
        result = subprocess.run(
            [
                "docker", "exec", "-i", *extra, pg_container,
                "pg_restore", "-U", database.user, "-d", database.name,
                "--no-owner", "--no-acl",
            ],
            stdin=handle, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    return result.returncode == 0


def _psql_scalar(pg_container: str, sql: str) -> str:
    result = subprocess.run(
        ["docker", "exec", pg_container, "psql", "-U", "beecodeai", "-d", "beecodeai", "-Atqc", sql],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return ""
    return (result.stdout or b"").decode("utf-8", "replace").strip()


def _psql_stdin(pg_container: str, sql: str, code: str, message: str) -> None:
    result = subprocess.run(
        [
            "docker", "exec", "-i", pg_container,
            "psql", "-U", "beecodeai", "-d", "beecodeai",
            "-v", "ON_ERROR_STOP=1", "-f", "-",
        ],
        input=sql.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die(code, message)


def _create_pgpass(pg_container: str, database: Database) -> str:
    """Write a 0600 .pgpass inside the PG container via stdin (never host argv)."""
    if not database.password:
        return ""
    path = f"/tmp/beecodeai-pgpass-{os.getpid()}-{os.urandom(2).hex()}"
    line = ":".join(
        _pgpass_escape(value)
        for value in ("localhost", "5432", database.name, database.user, database.password)
    ) + "\n"
    result = subprocess.run(
        ["docker", "exec", "-i", pg_container, "sh", "-c", f"umask 077; cat > {path}"],
        input=line.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return ""
    return path


def _drop_pgpass(pg_container: str, path: str) -> None:
    subprocess.run(
        ["docker", "exec", pg_container, "rm", "-f", path],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def _pgpass_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace(":", "\\:")


def _literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _ident(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


# --- Isolated restore used by the restore drill ---

def require_image() -> str:
    result = subprocess.run(
        ["docker", "image", "inspect", GITEA_IMAGE],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        die("gitea_image_missing", f"缺少离线镜像：{GITEA_IMAGE}")
    return GITEA_IMAGE


def prepare_data(etc_dir: str, repos_dir: str, data_dir: str) -> None:
    """Lay restored files out exactly like a live /data before starting Gitea."""
    if not os.path.isdir(repos_dir):
        die("gitea_restore_failed", f"恢复结果缺少 Gitea 仓库：{repos_dir}")
    # The container user (uid 1000) must traverse the /data root.
    os.makedirs(data_dir, mode=0o755, exist_ok=True)
    os.chmod(data_dir, 0o755)
    repos_dst = os.path.join(data_dir, "git", "repositories")
    os.makedirs(repos_dst, exist_ok=True)
    # The image entrypoint only chowns /data/git when its owner is wrong; if it
    # creates .ssh itself it stays root-owned and `gitea admin regenerate keys`
    # (running as git) cannot write authorized_keys. Pre-create it as git.
    ssh_dir = os.path.join(data_dir, "git", ".ssh")
    os.makedirs(ssh_dir, mode=0o700, exist_ok=True)
    os.chmod(ssh_dir, 0o700)
    result = subprocess.run(["cp", "-a", repos_dir + "/.", repos_dst + "/"])
    if result.returncode != 0:
        die("gitea_restore_failed", "恢复 Gitea 仓库文件失败")

    app_ini = os.path.join(etc_dir, "app.ini")
    if not os.path.isfile(app_ini):
        die("gitea_restore_failed", f"恢复结果缺少 Gitea app.ini：{app_ini}")
    conf_dir = os.path.join(data_dir, "gitea", "conf")
    os.makedirs(conf_dir, exist_ok=True)
    shutil.copy2(app_ini, os.path.join(conf_dir, "app.ini"))
    os.chmod(os.path.join(conf_dir, "app.ini"), 0o600)

    jwt_src = os.path.join(etc_dir, "jwt")
    if os.path.isdir(jwt_src):
        jwt_dst = os.path.join(data_dir, "gitea", "jwt")
        shutil.copytree(jwt_src, jwt_dst)
        private = os.path.join(jwt_dst, "private.pem")
        if os.path.isfile(private):
            os.chmod(private, 0o600)

    ssh_src = os.path.join(etc_dir, "ssh")
    if os.path.isdir(ssh_src):
        ssh_dst = os.path.join(data_dir, "ssh")
        shutil.copytree(ssh_src, ssh_dst)
        os.chmod(ssh_dst, 0o700)
        for name in os.listdir(ssh_dst):
            path = os.path.join(ssh_dst, name)
            if os.path.isfile(path):
                os.chmod(path, 0o600)

    admin_src = os.path.join(etc_dir, "admin-password")
    if os.path.isfile(admin_src):
        admin_dst = os.path.join(data_dir, "admin-password")
        shutil.copy2(admin_src, admin_dst)
        os.chmod(admin_dst, 0o600)

    # The container runs as git (uid/gid 1000) and must own its config + repos.
    result = subprocess.run(
        [
            "chown", "-R", "1000:1000",
            os.path.join(data_dir, "git"),
            os.path.join(data_dir, "gitea"),
        ],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    # Only the /data root itself: ssh and admin-password stay root-owned.
    result = result.returncode == 0 and subprocess.run(
        ["chown", "1000:1000", data_dir],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    ).returncode == 0
    if not result:
        die("gitea_restore_failed", "无法修正 Gitea 数据目录属主（需要 root）")


def start_isolated(
    container: str,
    network: str,
    pg_container: str,
    image: str,
    data_dir: str,
    database: Database,
) -> None:
    result = None
    fd, env_file = tempfile.mkstemp(prefix="beecodeai-gitea-env-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(
                "\n".join(
                    [
                        "GITEA__database__DB_TYPE=postgres",
                        f"GITEA__database__HOST={pg_container}:5432",
                        f"GITEA__database__NAME={database.name}",
                        f"GITEA__database__USER={database.user}",
                        f"GITEA__database__PASSWD={database.password}",
                        "GITEA__database__SSL_MODE=disable",
                        "GITEA__security__INSTALL_LOCK=true",
                        "GITEA__server__ROOT_URL=http://127.0.0.1/",
                        "GITEA__server__SSH_LISTEN_PORT=22",
                        "GITEA__actions__ENABLED=false",
                    ]
                )
                + "\n"
            )
        os.chmod(env_file, 0o600)
        result = subprocess.run(
            [
                "docker", "run", "-d", "--name", container, "--network", network,
                "--env-file", env_file,
                "-p", f"127.0.0.1::{GITEA_INTERNAL_PORT}",
                "-v", f"{data_dir}:/data",
                image,
            ],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
    finally:
        try:
            os.unlink(env_file)
        except OSError:
            pass
    if result is None or result.returncode != 0:
        die("gitea_restore_failed", "无法启动隔离 Gitea")


def regenerate(container: str) -> None:
    for subcommand in ("keys", "hooks"):
        result = subprocess.run(
            ["docker", "exec", "-u", "git", container, "gitea", "admin", "regenerate", subcommand],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        if result.returncode != 0:
            die("gitea_restore_failed", f"gitea admin regenerate {subcommand} 失败")


def verify_repositories(container: str, repos_root: str) -> None:
    """git fsck a representative repository and prove a HEAD resolves.

    Checking every repository would make the weekly drill unbounded on large
    instances; file counts and bytes are already covered by the audit.
    """
    repos = _repository_paths(repos_root)
    if not repos:
        log("gitea: no repositories to verify")
        return
    target = repos[0]
    head = ""
    for relative in repos:
        head = _git_output(container, relative, "rev-parse", "HEAD")
        if head:
            target = relative
            break
    path = f"{REPOS_DIR_IN_CONTAINER}/{target}"
    result = subprocess.run(
        [
            "docker", "exec", "-u", "git", container,
            "git", "-c", "safe.directory=*", "-C", path, "fsck", "--no-progress",
        ],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    if result.returncode != 0:
        die("gitea_fsck_failed", f"git fsck 失败：{target}")
    log(f"gitea: git fsck ok ({target}, HEAD={head or 'empty'}, {len(repos)} repos)")


def _git_output(container: str, relative: str, *args) -> str:
    result = subprocess.run(
        [
            "docker", "exec", "-u", "git", container,
            "git", "-c", "safe.directory=*",
            "-C", f"{REPOS_DIR_IN_CONTAINER}/{relative}", *args,
        ],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        return ""
    return (result.stdout or b"").decode("utf-8", "replace").strip()


def _repository_paths(root: str) -> list:
    repos = []
    try:
        owners = sorted(os.listdir(root))
    except OSError:
        return repos
    for owner in owners:
        owner_dir = os.path.join(root, owner)
        if not os.path.isdir(owner_dir):
            continue
        for name in sorted(os.listdir(owner_dir)):
            if name.endswith(".git") and os.path.isdir(os.path.join(owner_dir, name)):
                repos.append(f"{owner}/{name}")
    return repos
