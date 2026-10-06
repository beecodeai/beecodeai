#!/usr/bin/env bash
# Isolated restore helper for BeeCodeAI enterprise backup.
#   restore_data   : DB + attachments from the data repo, deploy.env from the key repo
#   restore_server : start an isolated Server against the restored data
# Sourceable (functions) or runnable:
#   restore.sh --data-snapshot latest --key-snapshot latest \
#              --deployment drill --data-dir <path> --target-port <n> [--force] [--no-server]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=usb.sh
. "$HERE/usb.sh"

umask 077

RESTORE_PG_IMAGE="${RESTORE_PG_IMAGE:-postgres:17.11-bookworm}"
SERVER_INTERNAL_PORT=9630
RESTORE_FORCE="${RESTORE_FORCE:-0}"
VALIDATED_DATA_DIR=""
LOCK_HELD=0

iso_down() {
  local code="$1"
  docker rm -f "beecodeai-server-${code}" "beecodeai-postgres-${code}" >/dev/null 2>&1 || true
  docker volume rm "beecodeai-${code}-pgdata" "beecodeai-${code}-server-attachments" >/dev/null 2>&1 || true
  docker network rm "beecodeai-${code}-iso" >/dev/null 2>&1 || true
}

iso_wait_pg() {
  local pg="$1"
  for _ in $(seq 1 90); do
    if docker exec "$pg" psql -U beecodeai -d beecodeai -Atqc 'select 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

iso_wait_health() {
  local port="$1"
  for _ in $(seq 1 90); do
    if curl -fsS -m 2 -X POST "http://127.0.0.1:${port}/api/server/health" \
        -H 'content-type: application/json' -d '{}' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# validate_data_dir <dir> -> sets VALIDATED_DATA_DIR; returns 1 if not under the
# dedicated backup tree. Refuses to delete an existing non-empty dir without --force.
validate_data_dir() {
  local d="$1" real
  case "$d" in
    /var/lib/beecodeai-backup/*) ;;
    *) return 1 ;;
  esac
  real="$(realpath -m -- "$d")" || return 1
  case "$real" in
    /var/lib/beecodeai-backup/*) ;;
    *) return 1 ;;
  esac
  if [[ -e "$real" && -n "$(ls -A -- "$real" 2>/dev/null)" && "$RESTORE_FORCE" != "1" ]]; then
    log "data-dir exists and is not empty: $real (pass --force to overwrite)"
    return 1
  fi
  VALIDATED_DATA_DIR="$real"
  return 0
}

# restore_data <code> <data-dir> <data-snapshot> <key-snapshot>
restore_data() {
  local code="$1" data_dir="$2" data_snap="$3" key_snap="$4"
  local stage_rel="${BEECODEAI_BACKUP_STAGE_DIR#/}"
  local deploy_rel="$BEECODEAI_BACKUP_DEPLOY_ENV"

  validate_data_dir "$data_dir" || die config "invalid or non-empty restore data-dir: $data_dir"
  data_dir="$VALIDATED_DATA_DIR"
  rm -rf "$data_dir"
  mkdir -p "$data_dir/data" "$data_dir/key"

  RESTIC_REPOSITORY="$BEECODEAI_BACKUP_RESTIC_REPOSITORY" RESTIC_PASSWORD_FILE="$BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE" \
    restic restore "$data_snap" --target "$data_dir/data" >/dev/null \
    || die restore_failed "restic restore (data) failed"
  RESTORED_STAGE="$data_dir/data/$stage_rel"
  [[ -f "$RESTORED_STAGE/db.dump" ]] || die restore_failed "restored dump missing: $RESTORED_STAGE/db.dump"

  RESTIC_REPOSITORY="$BEECODEAI_BACKUP_KEY_REPOSITORY" RESTIC_PASSWORD_FILE="$BEECODEAI_BACKUP_KEY_PASSWORD_FILE" \
    restic restore "$key_snap" --target "$data_dir/key" >/dev/null \
    || die restore_failed "restic restore (key) failed"
  RESTORED_ENV="$data_dir/key$deploy_rel"
  [[ -r "$RESTORED_ENV" ]] || die restore_failed "restored deploy.env missing: $RESTORED_ENV"

  set -a
  # shellcheck disable=SC1090
  . "$RESTORED_ENV"
  set +a
  SERVER_BUILD_ID="${SERVER_BUILD_ID:?restored deploy.env missing SERVER_BUILD_ID}"
  : "${SECRET_KEY:?restored deploy.env missing SECRET_KEY}"
  : "${DB_PASSWORD:?restored deploy.env missing DB_PASSWORD}"

  ISO_NET="beecodeai-${code}-iso"
  ISO_PG="beecodeai-postgres-${code}"
  ISO_SERVER="beecodeai-server-${code}"
  ISO_ATT="beecodeai-${code}-server-attachments"
  ISO_PGVOL="beecodeai-${code}-pgdata"

  docker network create "$ISO_NET" >/dev/null
  docker volume create "$ISO_PGVOL" >/dev/null
  docker run -d --name "$ISO_PG" --network "$ISO_NET" \
    -e POSTGRES_USER=beecodeai -e POSTGRES_PASSWORD="$DB_PASSWORD" -e POSTGRES_DB=beecodeai \
    -v "$ISO_PGVOL:/var/lib/postgresql/data" "$RESTORE_PG_IMAGE" >/dev/null
  iso_wait_pg "$ISO_PG" || die restore_failed "isolated postgres did not become ready"

  docker exec -i "$ISO_PG" pg_restore -U beecodeai -d beecodeai --no-owner --no-acl <"$RESTORED_STAGE/db.dump" \
    || die restore_failed "pg_restore failed"

  docker volume create "$ISO_ATT" >/dev/null
  if [[ -d "$RESTORED_STAGE/attachments" ]]; then
    docker run --rm -v "$ISO_ATT:/dst" -v "$RESTORED_STAGE/attachments:/src:ro" "$RESTORE_PG_IMAGE" \
      sh -c 'cp -a /src/. /dst/' >/dev/null || die restore_failed "attachments restore failed"
  fi

  RESTORED_DUMP="$RESTORED_STAGE/db.dump"
  RESTORED_ATT="$RESTORED_STAGE/attachments"
  export ISO_NET ISO_PG ISO_SERVER ISO_ATT ISO_PGVOL ISO_PORT RESTORED_DUMP RESTORED_ATT SERVER_BUILD_ID
}

# restore_server <code> <host-port>   (requires restore_data; uses loaded deploy.env)
restore_server() {
  local code="$1" port="$2"
  local artifacts="${BEECODEAI_BACKUP_SERVER_ARTIFACTS_DIR:-$BEECODEAI_BACKUP_DEPLOY_DIR/server-artifacts}"
  [[ -d "$artifacts" ]] || die restore_failed "server artifacts dir missing: $artifacts"
  docker run -d --name "$ISO_SERVER" --network "$ISO_NET" \
    -e BEECODEAI_SERVER_DATABASE_URL="postgresql://beecodeai:${DB_PASSWORD}@${ISO_PG}:5432/beecodeai" \
    -e BEECODEAI_SERVER_PUBLIC_URL="http://127.0.0.1:${port}" \
    -e BEECODEAI_SERVER_INTERNAL_URL="http://127.0.0.1:${port}" \
    -e BEECODEAI_SERVER_ATTACHMENT_DIR=/var/lib/beecodeai-server/attachments \
    -e BEECODEAI_SERVER_ARTIFACTS_DIR=/var/lib/beecodeai-server/artifacts \
    -e BEECODEAI_SERVER_DEPLOYMENT="$code" \
    -e BEECODEAI_SERVER_BOOTSTRAP_CODE="${BOOTSTRAP_CODE:-}" \
    -e BEECODEAI_SERVER_SECRET_KEY="$SECRET_KEY" \
    -p "127.0.0.1:${port}:${SERVER_INTERNAL_PORT}" \
    -v "$ISO_ATT:/var/lib/beecodeai-server/attachments" \
    -v "$artifacts:/var/lib/beecodeai-server/artifacts:ro" \
    "beecodeai-server:${SERVER_BUILD_ID}" >/dev/null
  ISO_PORT="$port"
  export ISO_PORT
}

# runnable entry point
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  RCODE="" RDATA_DIR="" RPORT="" RDATA_SNAP="latest" RKEY_SNAP="latest" RNO_SERVER=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --data-snapshot) RDATA_SNAP="$2"; shift 2 ;;
      --key-snapshot) RKEY_SNAP="$2"; shift 2 ;;
      --deployment) RCODE="$2"; shift 2 ;;
      --data-dir) RDATA_DIR="$2"; shift 2 ;;
      --target-port) RPORT="$2"; shift 2 ;;
      --no-server) RNO_SERVER=1; shift ;;
      --force) RESTORE_FORCE=1; shift ;;
      *) echo "unknown arg: $1" >&2; exit 2 ;;
    esac
  done
  [[ -n "$RCODE" && -n "$RDATA_DIR" && -n "$RPORT" ]] || { echo "usage: restore.sh --deployment <code> --data-dir <path> --target-port <n> [--force]" >&2; exit 2; }
  cleanup_restore() {
    local rc=$?
    [[ "$LOCK_HELD" == "1" ]] && usb_umount || true
    exit "$rc"
  }
  trap cleanup_restore EXIT
  load_config
  [[ "$RCODE" == "$BEECODEAI_BACKUP_DEPLOYMENT" ]] && { echo "refusing live deployment code: $RCODE" >&2; exit 2; }
  require_cmd docker
  require_cmd restic
  usb_lock || { echo "another backup job is running" >&2; exit 3; }
  LOCK_HELD=1
  usb_mount || die mount_error "USB mount failed or sentinel missing"
  restore_data "$RCODE" "$RDATA_DIR" "$RDATA_SNAP" "$RKEY_SNAP"
  if [[ "$RNO_SERVER" == "0" ]]; then
    restore_server "$RCODE" "$RPORT"
    iso_wait_health "$RPORT" || die smoke_failed "isolated server did not become healthy"
  fi
  log "restore ok: deployment=$RCODE data-dir=$RDATA_DIR pg=$ISO_PG server=$ISO_SERVER port=$RPORT"
fi
