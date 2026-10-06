#!/usr/bin/env bash
# shellcheck disable=SC2034  # status globals are read by lib.sh write_status (sourced)
# Restic repository integrity check (data + key repos). Weekly subset / monthly full.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=usb.sh
. "$HERE/usb.sh"

FULL=0
[[ "${1:-}" == "--full" ]] && FULL=1

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STARTED_AT="$(iso_now)"
START_EPOCH="$(date +%s)"
RESULT="failure"
ERROR_CODE="unknown"
STATUS_KIND="check"
LOCK_HELD=0

cleanup() {
  local rc=$?
  [[ "$LOCK_HELD" == "1" ]] && usb_umount || true
  DURATION_MS=$(( ($(date +%s) - START_EPOCH) * 1000 ))
  write_status "$RESULT" "$ERROR_CODE" "" || true
  exit "$rc"
}
trap cleanup EXIT

load_config
require_cmd restic
usb_lock || { RESULT="skipped"; ERROR_CODE="locked"; exit 0; }
LOCK_HELD=1
usb_mount || die mount_error "USB mount failed or sentinel missing"

check_repo() {
  local name="$1" repo="$2" pass="$3"
  export RESTIC_REPOSITORY="$repo" RESTIC_PASSWORD_FILE="$pass"
  if [[ "$FULL" == "1" ]]; then
    restic check --read-data >/dev/null 2>&1 || die check_failed "$name repo full check failed"
  else
    restic check --read-data-subset="${BEECODEAI_BACKUP_CHECK_SUBSET:-5%}" >/dev/null 2>&1 \
      || die check_failed "$name repo check failed"
  fi
}
check_repo data "$BEECODEAI_BACKUP_RESTIC_REPOSITORY" "$BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"
check_repo key "$BEECODEAI_BACKUP_KEY_REPOSITORY" "$BEECODEAI_BACKUP_KEY_PASSWORD_FILE"

RESULT="success"; ERROR_CODE=""
log "restic check ok (full=$FULL)"
