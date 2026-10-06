"""Shared helpers for the BeeCodeAI enterprise backup engine.

Deliberately small: configuration parsing (systemd EnvironmentFile compatible),
the status-directory JSONL contract, USB window mount + locks, and subprocess /
hash helpers. Command modules build on these primitives.

Only the Python standard library is used.
"""
from __future__ import annotations

import datetime as _dt
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import urllib.request

DEFAULT_ENV_FILE = "/etc/beecodeai/backup.env"
DEFAULT_STATE_DIR = "/var/lib/beecodeai-backup"
DEFAULT_LOCK_FILE = "/run/beecodeai-backup.lock"
DEFAULT_USB_LOCK_FILE = "/run/beecodeai-backup-usb.lock"

# Status JSONL contract (see README section 状态目录契约).
STATUS_SCHEMA = 1
# Long external commands append a same-phase heartbeat line on this interval so
# the consumer can tell "still running" from "crashed" without a fixed timeout.
STATUS_HEARTBEAT_SECONDS = 300
ERROR_MESSAGE_LIMIT = 300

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
    """A failure carrying one of the status errorCode values."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class Interrupted(Exception):
    """Raised from a signal handler so finally blocks run before exiting."""

    def __init__(self, signum: int):
        super().__init__(f"terminated by signal {signum}")
        self.signum = signum


def die(code: str, message: str):
    raise EngineError(code, message)


def log(message: str) -> None:
    ts = _dt.datetime.now().astimezone().isoformat(timespec="seconds")
    print(f"{ts} {message}", file=sys.stderr, flush=True)


def iso_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def utc_stamp() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def new_run_id() -> str:
    """One timestamp plus 6 random hex chars; also the JSONL file name."""
    return f"{utc_stamp()}-{os.urandom(3).hex()}"


def default_status_dir(deployment: str) -> str:
    return os.path.join(DEFAULT_STATE_DIR, "status", deployment or "default")


def default_stage_dir(deployment: str) -> str:
    return os.path.join(DEFAULT_STATE_DIR, "stage", deployment or "default")


def default_lock_file(deployment: str) -> str:
    return f"/run/beecodeai-backup-{deployment or 'default'}.lock"


def usb_lock_path(cfg: "Config") -> str:
    """One lock per physical USB disk (keyed by device UUID), shared by deployments."""
    source = cfg.get("BEECODEAI_BACKUP_USB_BY_UUID") or cfg.get("BEECODEAI_BACKUP_USB_MOUNT") or ""
    key = re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(source)) if source else ""
    return f"/run/beecodeai-backup-usb-{key}.lock" if key else DEFAULT_USB_LOCK_FILE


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
            error = f"配置不可读：{path}（请设置 BEECODEAI_BACKUP_ENV_FILE）"
        else:
            try:
                values = parse_env_file(path)
            except OSError as exc:
                error = f"配置不可读：{path}（{exc}）"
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
            die("unknown", f"{key}：参数未设置")
        return value

    def require(self, key: str):
        """Required value treated as a configuration error."""
        value = self.get(key)
        if value is None:
            die("config", f"{key}：缺少必需配置")
        return value


class StatusLog:
    """Single-writer JSONL run log: <status>/<deployment>/<YYYY-MM>/<runId>.jsonl.

    Writes run_started / run_phase / run_finished event lines. A background
    heartbeat re-appends the current phase every STATUS_HEARTBEAT_SECONDS so the
    consumer can tell a live-but-silent run from a crashed one. All appends go
    through one lock + one write + fsync, so lines never interleave.
    """

    def __init__(self, status_dir: str, deployment: str, kind: str, run_id: str):
        self.status_dir = status_dir
        self.deployment = deployment
        self.kind = kind
        self.run_id = run_id
        self._current_phase = ""
        self.path = None
        self.failed = False
        self._closed = False
        self._handle = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._heartbeat = threading.Thread(
            target=self._heartbeat_loop, name="backup-status-heartbeat", daemon=True
        )

    def start(self) -> None:
        try:
            month = f"{self.run_id[0:4]}-{self.run_id[4:6]}"
            outdir = os.path.join(self.status_dir, month)
            os.makedirs(outdir, exist_ok=True)
            os.chmod(self.status_dir, 0o755)
            os.chmod(outdir, 0o755)
            self.path = os.path.join(outdir, f"{self.run_id}.jsonl")
            self._handle = open(self.path, "a", encoding="utf-8")
            os.chmod(self.path, 0o644)
        except OSError as exc:
            self.failed = True
            log(f"cannot create status file under {self.status_dir}: {exc}")
            return
        self.append("run_started")
        self._heartbeat.start()

    def append(self, event: str, **fields) -> None:
        if self.failed or self._closed or self._handle is None:
            return
        record = {
            "schema": STATUS_SCHEMA,
            "event": event,
            "deployment": self.deployment,
            "kind": self.kind,
            "runId": self.run_id,
            "occurredAt": iso_now(),
        }
        record.update(fields)
        raw = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
        with self._lock:
            if self.failed or self._closed or self._handle is None:
                return
            try:
                self._handle.write(raw)
                self._handle.flush()
                os.fsync(self._handle.fileno())
            except OSError as exc:
                self.failed = True
                log(f"cannot write status file {self.path}: {exc}")

    def phase(self, name: str) -> None:
        self._current_phase = name
        self.append("run_phase", phase=name)

    def finish(self, **fields) -> None:
        self._stop.set()
        if self._heartbeat.is_alive():
            self._heartbeat.join(timeout=2.0)
        self.append("run_finished", **fields)
        with self._lock:
            self._closed = True
            if self._handle is not None:
                try:
                    self._handle.close()
                except OSError:
                    pass
                self._handle = None

    def _heartbeat_loop(self) -> None:
        while not self._stop.wait(STATUS_HEARTBEAT_SECONDS):
            if self._closed or not self._current_phase:
                continue
            self.append("run_phase", phase=self._current_phase)


class Run:
    """Per-invocation state for the status-writing commands."""

    def __init__(self, kind: str, cfg: Config):
        self.kind = kind
        self.cfg = cfg
        self.deployment = cfg.get("BEECODEAI_BACKUP_DEPLOYMENT") or ""
        self.status_dir = cfg.get("BEECODEAI_BACKUP_STATUS_DIR") or default_status_dir(self.deployment)
        self.run_id = new_run_id()
        self.started_at = iso_now()
        self.start_monotonic = time.monotonic()
        self.result = RESULT_FAILURE
        self.error_code = "unknown"
        self.error_message = ""
        self.db_dump_bytes = 0
        self.attachments_bytes = 0
        self.repo_total_bytes = 0
        self.data_snapshot_id = ""
        self.server_build_id = ""
        self.recovery_duration_ms = 0
        self.status = None
        self.finalized = False
        self.lock = JobLock(cfg.get("BEECODEAI_BACKUP_LOCK_FILE") or default_lock_file(self.deployment))
        self.usb_lock = JobLock(usb_lock_path(cfg))

    def start_status(self, dry_run: bool = False) -> None:
        if dry_run:
            return
        self.status = StatusLog(self.status_dir, self.deployment, self.kind, self.run_id)
        self.status.start()

    @property
    def status_failed(self) -> bool:
        return self.status is not None and self.status.failed

    def phase(self, name: str) -> None:
        if self.status is not None:
            self.status.phase(name)

    def fail(self, code: str, message: str) -> None:
        self.result = RESULT_FAILURE
        self.error_code = code
        self.error_message = message or ""

    def duration_ms(self) -> int:
        return int((time.monotonic() - self.start_monotonic) * 1000)

    def finalize(self):
        if self.finalized:
            return
        self.finalized = True
        if self.status is None:
            return
        fields = {
            "result": self.result,
            "errorCode": self.error_code,
            "errorMessage": (self.error_message or "")[:ERROR_MESSAGE_LIMIT],
            "durationMs": self.duration_ms(),
            "dbDumpBytes": int(self.db_dump_bytes),
            "attachmentsBytes": int(self.attachments_bytes),
            "repoTotalBytes": int(self.repo_total_bytes),
            "dataSnapshotId": self.data_snapshot_id,
            "serverBuildId": self.server_build_id,
        }
        if self.kind == "drill":
            fields["recoveryDurationMs"] = int(self.recovery_duration_ms)
        self.status.finish(**fields)


class JobLock:
    """Exclusive lock on a descriptor kept open until release().

    Non-blocking by default (a second job of the same deployment is skipped);
    blocking=True is used for the shared USB lock so concurrent deployments on
    one disk queue instead of skipping.
    """

    def __init__(self, path: str):
        self.path = path
        self.held = False
        self._fd = None

    def acquire(self, blocking: bool = False) -> bool:
        try:
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT, 0o600)
        except OSError as exc:
            log(f"cannot open lock file: {self.path} ({exc})")
            return False
        flags = fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB)
        try:
            fcntl.flock(fd, flags)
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
        die("config", f"缺少必需命令：{name}")


def ensure_status_dir(path: str) -> None:
    """Create the status directory; fail loud. Kept for callers that want an early check."""
    try:
        os.makedirs(path, exist_ok=True)
    except OSError as exc:
        die("unknown", f"无法创建状态目录：{path}（{exc}）")


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def du_sb(path: str):
    """Return du -sb output (apparent bytes) or None."""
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
