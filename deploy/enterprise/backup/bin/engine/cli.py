"""Command dispatcher and top-level lifecycle for beecodeai-backup."""
from __future__ import annotations

import os
import signal
import sys
import traceback

from . import audit, backup, check, drill, gitea, restore
from .core import Config, EngineError, Interrupted, log


def _handler(signum, _frame):
    raise Interrupted(signum)


def _install_signal_handlers() -> None:
    signal.signal(signal.SIGTERM, _handler)
    signal.signal(signal.SIGINT, _handler)


USAGE = "usage: beecodeai-backup {backup|check|restore|restore-drill|audit|resume-gitea} [options]"


def main(argv) -> int:
    os.umask(0o077)
    _install_signal_handlers()
    if not argv or argv[0] in ("-h", "--help"):
        print(USAGE, file=sys.stderr)
        return 2
    command, rest = argv[0], argv[1:]
    try:
        if command == "backup":
            return backup.run(rest)
        if command == "check":
            return check.run(rest)
        if command == "restore":
            return restore.run(rest)
        if command == "restore-drill":
            return drill.run(rest)
        if command == "audit":
            return audit.main(rest)
        if command == "resume-gitea":
            # Idempotent recovery hook (ExecStopPost / boot oneshot): no marker
            # means nothing was interrupted, so this is a no-op.
            gitea.resume_from_marker(Config.load())
            return 0
        print(f"unknown command: {command}", file=sys.stderr)
        print(USAGE, file=sys.stderr)
        return 2
    except EngineError as exc:
        log(f"ERROR[{exc.code}]: {exc}")
        return 1
    except Interrupted as exc:
        log(str(exc))
        return 128 + exc.signum
    except SystemExit:
        raise
    except Exception as exc:
        log(f"ERROR[unknown]: {exc}")
        traceback.print_exc()
        return 1
