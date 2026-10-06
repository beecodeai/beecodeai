#!/usr/bin/env bash
# shellcheck disable=SC2034  # status globals are read by lib.sh write_status (sourced)
# BeeCodeAI enterprise backup:
#   database (pg_dump -Fc) + attachments -> restic "data" repo (no secrets);
#   deploy.env (master key etc.)       -> restic "key"  repo (separate passphrase).
# Window-mounts the USB disk; ALL exit paths write a status record, unmount, and
# remove the 0700 stage (which holds plaintext DB data) so nothing sensitive lingers.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=usb.sh
. "$HERE/usb.sh"

umask 077

DRY_RUN=0
KEEP_STAGE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --keep-stage) KEEP_STAGE=1 ;;
    *) die config "unknown arg: $arg" ;;
  esac
done

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STARTED_AT="$(iso_now)"
START_EPOCH="$(date +%s)"
RESULT="failure"
ERROR_CODE="unknown"
DB_DUMP_BYTES=0
ATTACHMENTS_BYTES=0
REPO_TOTAL_BYTES=0
SNAPSHOT_ID=""
SERVER_BUILD_ID=""
STAGE=""
LOCK_HELD=0

# Per-table row counts, as one canonical JSON object. Stored in MANIFEST.json so the
# restore drill can verify "restored <-> backup" instead of comparing to the live DB
# (which changes between the 02:00 backup and the Sunday 04:00 drill).
TABLES_SQL="select coalesce(jsonb_object_agg(tablename, c), '{}'::jsonb)::text from (select tablename, (xpath('/row/c/text()', query_to_xml(format('select count(*)::int as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::int as c from pg_tables where schemaname='public') s"

cleanup() {
  local rc=$?
  # A run that did not get the lock must NOT touch resources the holder is using.
  if [[ "$LOCK_HELD" == "1" ]]; then
    if [[ -n "$STAGE" && "$KEEP_STAGE" != "1" ]]; then
      rm -rf "$STAGE" 2>/dev/null || true
    fi
    usb_umount || true
  fi
  DURATION_MS=$(( ($(date +%s) - START_EPOCH) * 1000 ))
  write_status "$RESULT" "$ERROR_CODE" "" || true
  exit "$rc"
}
trap cleanup EXIT

load_config
require_cmd docker
require_cmd restic
require_cmd sha256sum

STAGE="${BEECODEAI_BACKUP_STAGE_DIR:?}"
STATUS_DIR="${BEECODEAI_BACKUP_STATUS_DIR:?}"
case "$STAGE" in
  /var/lib/beecodeai-backup/*) ;;
  *) die config "refusing to use unexpected stage dir: $STAGE" ;;
esac
mkdir -p "$STATUS_DIR"

count_tables() {
  docker exec "$BEECODEAI_BACKUP_PG_CONTAINER" \
    psql -U "$BEECODEAI_BACKUP_DB_USER" -d "$BEECODEAI_BACKUP_DB" -Atqc "$TABLES_SQL"
}

# contention is a skip, not a failure (avoids false alerts from overlapping timers);
# a skipped run returns before creating the stage or mounting the USB.
usb_lock || { RESULT="skipped"; ERROR_CODE="locked"; exit 0; }
LOCK_HELD=1
mkdir -p "$STAGE"
chmod 0700 "$STAGE" 2>/dev/null || true

# 1) preflight + window mount
docker inspect -f '{{.State.Health.Status}}' "$BEECODEAI_BACKUP_PG_CONTAINER" 2>/dev/null | grep -qx healthy \
  || die pg_unhealthy "postgres container not healthy: $BEECODEAI_BACKUP_PG_CONTAINER"
usb_mount || die mount_error "USB mount failed or sentinel missing"

SERVER_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$BEECODEAI_BACKUP_SERVER_CONTAINER" 2>/dev/null || true)"
SERVER_BUILD_ID="${SERVER_IMAGE##*:}"

# 2) pg_dump (single-transaction consistent snapshot, no downtime).
#    Row counts are captured around the dump; if they change (a write raced the dump),
#    retry so the manifest counts describe the same snapshot as the dump.
rm -rf "$STAGE"
mkdir -p "$STAGE"
chmod 0700 "$STAGE"
TABLES_JSON=""
attempt=0
while :; do
  attempt=$((attempt + 1))
  before="$(count_tables)"
  if ! docker exec "$BEECODEAI_BACKUP_PG_CONTAINER" \
        pg_dump -Fc --no-owner --no-acl -U "$BEECODEAI_BACKUP_DB_USER" -d "$BEECODEAI_BACKUP_DB" >"$STAGE/db.dump.tmp"; then
    die dump_failed "pg_dump failed"
  fi
  [[ -s "$STAGE/db.dump.tmp" ]] || die dump_failed "pg_dump produced an empty file"
  after="$(count_tables)"
  if [[ "$before" == "$after" ]]; then
    TABLES_JSON="$after"
    break
  fi
  if [[ "$attempt" -ge 3 ]]; then
    log "row counts changed across 3 dump attempts; using latest counts"
    TABLES_JSON="$after"
    break
  fi
  log "row counts changed during dump (attempt $attempt); retrying"
done
mv "$STAGE/db.dump.tmp" "$STAGE/db.dump"
chmod 0600 "$STAGE/db.dump" 2>/dev/null || true
DB_DUMP_BYTES="$(stat -c %s "$STAGE/db.dump")"

# 3) attachments: snapshot the source list FIRST, then copy, then fail-closed verify
mkdir -p "$STAGE/attachments"
if ! docker exec "$BEECODEAI_BACKUP_SERVER_CONTAINER" \
      sh -c 'cd /var/lib/beecodeai-server/attachments 2>/dev/null && find . -type f -printf "%P\t%s\n"; exit 0' >"$STAGE/attachments.source.list"; then
  die attachments_failed "cannot list source attachments"
fi
if ! docker cp "$BEECODEAI_BACKUP_SERVER_CONTAINER:/var/lib/beecodeai-server/attachments/." "$STAGE/attachments/" 2>/dev/null; then
  die attachments_failed "attachments copy failed"
fi
if [[ -s "$STAGE/attachments.source.list" ]]; then
  while IFS=$'\t' read -r rel size; do
    [[ -n "$rel" ]] || continue
    dst="$STAGE/attachments/$rel"
    if [[ ! -f "$dst" ]] || [[ "$(stat -c %s "$dst" 2>/dev/null)" != "$size" ]]; then
      die attachments_failed "attachment missing or size mismatch in backup: $rel"
    fi
  done <"$STAGE/attachments.source.list"
fi
chmod 0700 "$STAGE/attachments" 2>/dev/null || true
find "$STAGE/attachments" -type f -exec chmod 0600 {} + 2>/dev/null || true
ATTACHMENTS_BYTES="$(du -sb "$STAGE/attachments" | awk '{print $1}')"
ATTACHMENT_FILES="$(find "$STAGE/attachments" -type f | wc -l | tr -d ' ')"

# 4) manifest
DB_SHA256="$(sha256sum "$STAGE/db.dump" | awk '{print $1}')"
cat >"$STAGE/MANIFEST.json" <<JSON
{
  "schema": 1,
  "deployment": "$BEECODEAI_BACKUP_DEPLOYMENT",
  "createdAt": "$(iso_now)",
  "serverBuildId": "$SERVER_BUILD_ID",
  "db": { "file": "db.dump", "bytes": $DB_DUMP_BYTES, "sha256": "$DB_SHA256" },
  "attachments": { "files": $ATTACHMENT_FILES, "bytes": $ATTACHMENTS_BYTES },
  "tables": $TABLES_JSON
}
JSON
chmod 0600 "$STAGE/MANIFEST.json" 2>/dev/null || true

# 5) secret-leak self-check: no value from deploy.env may appear in the data repo
scan_secrets() {
  local envf="$BEECODEAI_BACKUP_DEPLOY_ENV"
  [[ -r "$envf" ]] || die config "deploy.env not readable: $envf"
  local key val
  for key in SECRET_KEY DB_PASSWORD MEILI_MASTER_KEY BOOTSTRAP_CODE POSTGRES_PASSWORD; do
    val="$(sed -n "s/^${key}=//p" "$envf" | head -1)"
    [[ -n "$val" ]] || continue
    if grep -rqF -- "$val" "$STAGE" 2>/dev/null; then
      die secret_scan_failed "a secret value from deploy.env appears in staged backup data"
    fi
  done
}
scan_secrets

if [[ "$DRY_RUN" == "1" ]]; then
  RESULT="success"; ERROR_CODE="dry_run"
  log "dry-run ok: db=$DB_DUMP_BYTES attachments=$ATTACHMENTS_BYTES files=$ATTACHMENT_FILES"
  exit 0
fi

# 6) data repo
export RESTIC_REPOSITORY="$BEECODEAI_BACKUP_RESTIC_REPOSITORY"
export RESTIC_PASSWORD_FILE="$BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE"
restic backup "$STAGE" --tag "deployment=$BEECODEAI_BACKUP_DEPLOYMENT" >/dev/null \
  || die restic_failed "data repo backup failed"
SNAPSHOT_ID="$(restic_last_snapshot_id)"
forget_args=(--keep-daily "${BEECODEAI_BACKUP_KEEP_DAILY:-14}" --keep-weekly "${BEECODEAI_BACKUP_KEEP_WEEKLY:-8}")
[[ "${BEECODEAI_BACKUP_KEEP_HOURLY:-0}" != "0" ]] && forget_args+=(--keep-hourly "$BEECODEAI_BACKUP_KEEP_HOURLY")
restic forget "${forget_args[@]}" --prune >/dev/null || die restic_failed "restic forget/prune failed (data repo)"

# 7) key repo
export RESTIC_REPOSITORY="$BEECODEAI_BACKUP_KEY_REPOSITORY"
export RESTIC_PASSWORD_FILE="$BEECODEAI_BACKUP_KEY_PASSWORD_FILE"
restic backup "$BEECODEAI_BACKUP_DEPLOY_ENV" --tag "deployment=$BEECODEAI_BACKUP_DEPLOYMENT" >/dev/null \
  || die restic_failed "key repo backup failed"
restic forget --keep-daily "${BEECODEAI_BACKUP_KEEP_DAILY:-14}" --keep-weekly "${BEECODEAI_BACKUP_KEEP_WEEKLY:-8}" --prune >/dev/null \
  || die restic_failed "restic forget/prune failed (key repo)"

REPO_TOTAL_BYTES="$(du -sb "$BEECODEAI_BACKUP_USB_MOUNT" 2>/dev/null | awk '{print $1}')"
RESULT="success"; ERROR_CODE=""
log "backup ok: snapshot=$SNAPSHOT_ID db=$DB_DUMP_BYTES attachments=$ATTACHMENTS_BYTES files=$ATTACHMENT_FILES"
