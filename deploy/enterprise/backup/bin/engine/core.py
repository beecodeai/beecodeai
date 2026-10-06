"""Shared helpers for the BeeCodeAI enterprise backup engine.

Deliberately small: configuration parsing (systemd EnvironmentFile compatible),
the frozen status-directory contract, USB window mount + flock, and subprocess
/ hash helpers. Command modules build on these primitives.

Only the Python standard library is used.
"""
from __future__ import annotations

import datetime as _dt
import fcntl
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import time
import urllib.request

DEFAULT_ENV_FILE = "/etc/beecodeai/backup.env"
DEFAULT_STATUS_DIR = "/var/lib/beecodeai-backup/status"
DEFAULT_LOCK_FILE = "/run/beecodeai-backup.lock"

RESULT_SUCCESS = "success"
RESULT_FAILURE = "failure"
RESULT_SKIPPED = "skipped"

# Secrets that must never appear in staged backup data (mirrors the Bash list).
SECRET_SCAN_KEYS = (
    "SECRET_KEY",
    "DB_PASSWORD",
    "MEILI_MASTER_KEY",
    "BOOTSTRAP_CODE",
    "POSTGRES_PASSWORD",
)


class EngineError(Exception):
    """A failure carrying one of the frozen status errorCode values."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def die(code: str, message: str):
    raise EngineError(code, message)


def log(message: str) -> None:
    ts = _dt.datetime.now().astimezone().isoformat(timespec="seconds")
    print(f"{ts} {message}", file=sys.stderr, flush=True)


def iso_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def utc_stamp() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def parse_env_file(path: str) -> dict:
    """Parse the systemd EnvironmentFile subset used by backup.env/deploy.env.

    Blank lines and lines starting with # or ; are ignored, an optional leading
    "export " is stripped, the value is everything after the first "=" with
    optional matching quotes removed, and no shell expansion is performed.
    """
    values = {}
    with open(path, "r", encoding="utf-8") as handle:
        for raw in handle:
            line = raw.strip()
            if not line or line[0] in "#;":
                continue
            if line.startswith("export "):
                line = line[len("export "):].lstrip()
            key, sep, value = line.partition("=")
            if not sep:
                continue
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            values[key] = value
    return values


class Config:
    """Read-only view over backup.env plus the process environment."""

    def __init__(self, path: str, values: dict, error=None):
        self.path = path
        self.values = values
        self.error = error

    @classmethod
    def load(cls, strict: bool = True) -> "Config":
        path = os.environ.get("BEECODEAI_BACKUP_ENV_FILE") or DEFAULT_ENV_FILE
        values = {}
        error = None
        if not os.path.isfile(path) or not os.access(path, os.R_OK):
            error = f"configuration not readable: {path} (set BEECODEAI_BACKUP_ENV_FILE)"
        else:
            try:
                values = parse_env_file(path)
            except OSError as exc:
                error = f"configuration not readable: {path} ({exc})"
        if error and strict:
            die("config", error)
        return cls(path, values, error)

    def get(self, key: str, default=None):
        value = self.values.get(key)
        if value is None or value == "":
            env = os.environ.get(key)
            if env is not None and env != "":
                value = env
        if value is None or value == "":
            return default
        return value

    def need(self, key: str):
        """Required value; mirrors the shell unbound-variable failure (unknown)."""
        value = self.get(key)
        if value is None:
            die("unknown", f"{key}: parameter null or not set")
        return value

    def require(self, key: str):
        """Required value treated as a configuration error."""
        value = self.get(key)
        if value is None:
            die("config", f"{key}: missing required configuration")
        return value


def write_status_record(
    status_dir: str,
    *,
    kind: str,
    run_id: str,
    started_at: str,
    result: str,
    error_code: str = "",
    deployment: str = "",
    db_dump_bytes: int = 0,
    attachments_bytes: int = 0,
    repo_total_bytes: int = 0,
    snapshot_id: str = "",
    server_build_id: str = "",
    duration_ms: int = 0,
    extra=None,
):
    """Atomically write one status record. Best effort; returns path or None.

    Keeps the frozen layout: <status>/<YYYY-MM>/<write-ts>-<runId>.json. When
    run_id is empty the pid is used (mirrors RUN_ID:-$$).
    """
    if not run_id:
        run_id = str(os.getpid())
    if not os.path.isdir(status_dir):
        log(f"status dir missing, skip status write: {status_dir}")
        return None
    month = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m")
    outdir = os.path.join(status_dir, month)
    try:
        os.makedirs(outdir, exist_ok=True)
        os.chmod(status_dir, 0o755)
        os.chmod(outdir, 0o755)
    except OSError:
        return None
    record = {
        "schema": 1,
        "kind": kind,
        "runId": run_id,
        "startedAt": started_at,
        "finishedAt": iso_now(),
        "durationMs": int(duration_ms),
        "result": result,
        "errorCode": error_code,
        "deployment": deployment,
        "dbDumpBytes": int(db_dump_bytes),
        "attachmentsBytes": int(attachments_bytes),
        "repoTotalBytes": int(repo_total_bytes),
        "snapshotId": snapshot_id,
        "serverBuildId": server_build_id,
    }
    if extra:
        record.update(extra)
    filename = f"{utc_stamp()}-{run_id}.json"
    final = os.path.join(outdir, filename)
    tmp = final + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(record, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.chmod(tmp, 0o644)
        os.replace(tmp, final)
        return final
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return None


class Run:
    """Per-invocation state for the status-writing commands."""

    def __init__(self, kind: str, cfg: Config):
        self.kind = kind
        self.cfg = cfg
        self.status_dir = cfg.get("BEECODEAI_BACKUP_STATUS_DIR") or DEFAULT_STATUS_DIR
        self.deployment = cfg.get("BEECODEAI_BACKUP_DEPLOYMENT") or ""
        self.run_id = f"{utc_stamp()}-{os.getpid()}"
        self.started_at = iso_now()
        self.start_monotonic = time.monotonic()
        self.result = RESULT_FAILURE
        self.error_code = "unknown"
        self.db_dump_bytes = 0
        self.attachments_bytes = 0
        self.repo_total_bytes = 0
        self.snapshot_id = ""
        self.server_build_id = ""
        self.extra = None
        self.lock = JobLock(cfg)
        self.finalized = False

    def duration_ms(self) -> int:
        return int((time.monotonic() - self.start_monotonic) * 1000)

    def finalize(self):
        if self.finalized:
            return None
        self.finalized = True
        return write_status_record(
            self.status_dir,
            kind=self.kind,
            run_id=self.run_id,
            started_at=self.started_at,
            result=self.result,
            error_code=self.error_code,
            deployment=self.deployment,
            db_dump_bytes=self.db_dump_bytes,
            attachments_bytes=self.attachments_bytes,
            repo_total_bytes=self.repo_total_bytes,
            snapshot_id=self.snapshot_id,
            server_build_id=self.server_build_id,
            duration_ms=self.duration_ms(),
            extra=self.extra,
        )


class JobLock:
    """Exclusive non-blocking lock held for the whole process lifetime.

    Uses fcntl.flock on a descriptor kept open until release(); shelling out to
    flock(1) would release the lock as soon as that helper exits.
    """

    def __init__(self, cfg: Config):
        self.path = cfg.get("BEECODEAI_BACKUP_LOCK_FILE") or DEFAULT_LOCK_FILE
        self.held = False
        self._fd = None

    def acquire(self) -> bool:
        try:
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT, 0o600)
        except OSError as exc:
            log(f"cannot open lock file: {self.path} ({exc})")
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            log(f"another backup job is already running (lock: {self.path})")
            return False
        self._fd = fd
        self.held = True
        return True

    def release(self) -> None:
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
        self.held = False


def _is_mountpoint(path: str) -> bool:
    if not path:
        return False
    result = subprocess.run(
        ["mountpoint", "-q", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    return result.returncode == 0


class Usb:
    """Window mount/unmount of the backup volume plus sentinel verification."""

    def __init__(self, cfg: Config):
        self.cfg = cfg

    def is_mounted(self) -> bool:
        return _is_mountpoint(self.cfg.get("BEECODEAI_BACKUP_USB_MOUNT"))

    def mount(self) -> bool:
        mnt = self.cfg.need("BEECODEAI_BACKUP_USB_MOUNT")
        dev = self.cfg.need("BEECODEAI_BACKUP_USB_BY_UUID")
        sentinel = self.cfg.need("BEECODEAI_BACKUP_USB_SENTINEL")
        try:
            os.makedirs(mnt, exist_ok=True)
        except OSError as exc:
            log(f"cannot create mount point {mnt}: {exc}")
            return False
        if _is_mountpoint(mnt):
            if not os.path.isfile(sentinel):
                log(f"mounted at {mnt} but sentinel missing: {sentinel}")
                return False
            return True
        try:
            mode = os.stat(dev).st_mode
        except OSError:
            log(f"USB device not present: {dev}")
            return False
        if not stat.S_ISBLK(mode):
            log(f"USB device not present: {dev}")
            return False
        if subprocess.run(["mount", dev, mnt]).returncode != 0:
            log(f"mount failed: {dev} -> {mnt}")
            return False
        if not os.path.isfile(sentinel):
            log(f"sentinel missing after mount: {sentinel} (refusing to use this volume)")
            self._umount_path(mnt)
            return False
        return True

    def umount(self) -> None:
        mnt = self.cfg.get("BEECODEAI_BACKUP_USB_MOUNT")
        if not mnt:
            return
        self._umount_path(mnt)

    @staticmethod
    def _umount_path(mnt: str) -> None:
        try:
            subprocess.run(["sync"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass
        if _is_mountpoint(mnt):
            if subprocess.run(["umount", mnt]).returncode != 0:
                log(f"umount failed: {mnt}")


def require_cmd(name: str) -> None:
    if shutil.which(name) is None:
        die("config", f"required command not found: {name}")


def ensure_status_dir(path: str) -> None:
    """Create the status directory (the old backup.sh did this); fail loud."""
    try:
        os.makedirs(path, exist_ok=True)
    except OSError as exc:
        die("unknown", f"cannot create status dir: {path} ({exc})")


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def du_sb(path: str):
    """Return du -sb output (apparent bytes) or None.

    Kept as the exact du(1) call so backup-time MANIFEST bytes (written by the
    old engine too) can be compared by audit after an upgrade.
    """
    result = subprocess.run(
        ["du", "-sb", path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    )
    if result.returncode != 0:
        return None
    fields = (result.stdout or b"").decode("utf-8", "replace").strip().split()
    if not fields:
        return None
    try:
        return int(fields[0])
    except ValueError:
        return None


def count_regular_files(root: str) -> int:
    """Count regular files under root, like find <root> -type f (no symlinks)."""
    count = 0
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        for name in filenames:
            try:
                if stat.S_ISREG(os.lstat(os.path.join(dirpath, name)).st_mode):
                    count += 1
            except OSError:
                continue
    return count


def file_contains_secret(path: str, secret: str) -> bool:
    needle = secret.encode("utf-8", "replace")
    if not needle:
        return False
    overlap = len(needle) - 1
    try:
        with open(path, "rb") as handle:
            tail = b""
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                if needle in tail + chunk:
                    return True
                tail = chunk[-overlap:] if overlap > 0 else b""
    except OSError:
        return False
    return False


def scan_dir_for_secret(root: str, secret: str) -> bool:
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        for name in filenames:
            if file_contains_secret(os.path.join(dirpath, name), secret):
                return True
    return False


def http_post_json(url: str, payload, headers=None, timeout: float = 2.0):
    """POST a JSON body and return the decoded JSON, raising on HTTP errors."""
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST")
    request.add_header("content-type", "application/json")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read(8 * 1024 * 1024)
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None


def run_quiet(cmd):
    """Run a command, discarding stdout, returning the exit code."""
    return subprocess.run(cmd, stdout=subprocess.DEVNULL).returncode
