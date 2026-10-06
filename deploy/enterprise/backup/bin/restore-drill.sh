#!/usr/bin/env bash
# shellcheck disable=SC2034  # status globals are read by lib.sh write_status (sourced)
# Automated restore drill: restore the latest snapshot into throwaway resources,
# audit row counts + attachments, smoke the API, record RTO, then clean up.
# Authenticated smoke uses BEECODEAI_BACKUP_DRILL_TOKEN, or EMAIL + PASSWORD.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=usb.sh
. "$HERE/usb.sh"
# shellcheck source=restore.sh
. "$HERE/restore.sh"

KEEP=0
[[ "${1:-}" == "--keep" ]] && KEEP=1

STATUS_KIND="drill"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STARTED_AT="$(iso_now)"
START_EPOCH="$(date +%s)"
RESULT="failure"
ERROR_CODE="unknown"
DRILL_CODE="drill"
DRILL_DIR="/var/lib/beecodeai-backup/restore-drill"
DRILL_PORT="19630"

cleanup() {
  local rc=$?
  [[ "$KEEP" == "1" ]] || iso_down "$DRILL_CODE" || true
  usb_umount || true
  DURATION_MS=$(( ($(date +%s) - START_EPOCH) * 1000 ))
  write_status "$RESULT" "$ERROR_CODE" "" || true
  exit "$rc"
}
trap cleanup EXIT

load_config
require_cmd docker
require_cmd restic
require_cmd curl
require_cmd node
[[ "$DRILL_CODE" == "$BEECODEAI_BACKUP_DEPLOYMENT" ]] && die config "drill code collides with live deployment: $DRILL_CODE"
usb_lock || { RESULT="skipped"; ERROR_CODE="locked"; exit 0; }
usb_mount || die mount_error "USB mount failed or sentinel missing"
iso_down "$DRILL_CODE" || true

RESTORE_START="$(date +%s)"
RESTORE_FORCE=1
restore_data "$DRILL_CODE" "$DRILL_DIR" "latest" "latest"

node "$HERE/audit.mjs" --dump "$RESTORED_DUMP" --attachments "$RESTORED_ATT" \
  --manifest "$RESTORED_STAGE/MANIFEST.json" \
  --source-pg "$BEECODEAI_BACKUP_PG_CONTAINER" --target-pg "$ISO_PG" \
  || die audit_failed "audit failed"

restore_server "$DRILL_CODE" "$DRILL_PORT"
iso_wait_health "$DRILL_PORT" || die smoke_failed "isolated server did not become healthy"

TOKEN="${BEECODEAI_BACKUP_DRILL_TOKEN:-}"
API="http://127.0.0.1:${DRILL_PORT}/api"
if [[ -z "$TOKEN" && -n "${BEECODEAI_BACKUP_DRILL_EMAIL:-}" && -n "${BEECODEAI_BACKUP_DRILL_PASSWORD:-}" ]]; then
  TOKEN="$(curl -fsS -X POST "$API/auth/login" -H 'content-type: application/json' \
    -d "{\"email\":\"${BEECODEAI_BACKUP_DRILL_EMAIL}\",\"password\":\"${BEECODEAI_BACKUP_DRILL_PASSWORD}\"}" \
    | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
  [[ -n "$TOKEN" ]] || die smoke_failed "auth/login returned no token"
fi
if [[ -n "$TOKEN" ]]; then
  for m in auth/me repo/list task/list; do
    curl -fsS -X POST "$API/$m" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' >/dev/null \
      || die smoke_failed "RPC $m failed"
  done
  TID="$(curl -fsS -X POST "$API/task/list" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' \
    | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p' | head -1)"
  if [[ -n "$TID" ]]; then
    curl -fsS -X POST "$API/task/get" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "{\"id\":$TID}" >/dev/null \
      || die smoke_failed "task/get failed"
    curl -fsS -X POST "$API/task/getEvents" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "{\"taskId\":$TID}" >/dev/null \
      || die smoke_failed "task/getEvents failed"
  fi
else
  log "drill: no drill token/credentials; skipping authenticated RPC smoke"
fi

RTO_MS=$(( ($(date +%s) - RESTORE_START) * 1000 ))
RESULT="success"; ERROR_CODE=""
log "restore drill ok: rtoMs=$RTO_MS target=$DRILL_CODE"