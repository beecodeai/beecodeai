"""BeeCodeAI enterprise backup engine - host-side Python implementation.

This package replaces the previous Bash scripts. It keeps the frozen contract:
the status directory under /var/lib/beecodeai-backup/status (schema=1), the
systemd entry points, and the failure semantics (every backup/check/drill run
writes exactly one status record and exits non-zero on failure).

Only the standard library is used.
"""
