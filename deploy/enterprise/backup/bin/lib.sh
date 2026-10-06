#!/usr/bin/env bash
# shellcheck disable=SC2034  # status globals are read by lib.sh write_status (sourced)
# Shared helpers for BeeCodeAI enterprise backup scripts. Source; do not execute.
# shellcheck shell=bash

log() { printf '%s %s\n' "$(date -Is)" "$*" >&2; }

# die <errorCode> <message...>: mark the run failed and exit.
# The top-level script's EXIT trap writes the status record.
die() {
  local code="$1"; shift
  RESULT="failure"
  ERROR_CODE="$code"
  log "ERROR[$code]: $*"
  exit 1
}

load_config() {
  local file="${BEECODEAI_BACKUP_ENV_FILE:-/etc/beecodeai/backup.env}"
  [[ -r "$file" ]] || die config "configuration not readable: $file (set BEECODEAI_BACKUP_ENV_FILE)"
  set -a
  # shellcheck disable=SC1090
  . "$file"
  set +a
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die config "required command not found: $1"
}

iso_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

json_str() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\t'/\\t}"
  printf '"%s"' "$s"
}

# write_status <result> <errorCode> [extra-json-fields-string]
# One file per run, under <status>/<YYYY-MM>/, atomic rename. Never contains secrets.
write_status() {
  local result="$1" error_code="${2:-}" extra="${3:-}"
  local dir="${BEECODEAI_BACKUP_STATUS_DIR:-/var/lib/beecodeai-backup/status}"
  [[ -d "$dir" ]] || { log "status dir missing, skip status write: $dir"; return 0; }
  local outdir month ts file tmp
  month="$(date -u +%Y-%m)"
  outdir="$dir/$month"
  mkdir -p "$outdir" 2>/dev/null || return 0
  chmod 0755 "$dir" "$outdir" 2>/dev/null || true
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  file="$outdir/${ts}-${RUN_ID:-$$}.json"
  tmp="${file}.tmp"
  {
    printf '{\n'
    printf '  "schema": 1,\n'
    printf '  "kind": %s,\n' "$(json_str "${STATUS_KIND:-backup}")"
    printf '  "runId": %s,\n' "$(json_str "${RUN_ID:-$$}")"
    printf '  "startedAt": %s,\n' "$(json_str "${STARTED_AT:-}")"
    printf '  "finishedAt": %s,\n' "$(json_str "$(iso_now)")"
    printf '  "durationMs": %s,\n' "${DURATION_MS:-0}"
    printf '  "result": %s,\n' "$(json_str "$result")"
    printf '  "errorCode": %s,\n' "$(json_str "$error_code")"
    printf '  "deployment": %s,\n' "$(json_str "${BEECODEAI_BACKUP_DEPLOYMENT:-}")"
    printf '  "dbDumpBytes": %s,\n' "${DB_DUMP_BYTES:-0}"
    printf '  "attachmentsBytes": %s,\n' "${ATTACHMENTS_BYTES:-0}"
    printf '  "repoTotalBytes": %s,\n' "${REPO_TOTAL_BYTES:-0}"
    printf '  "snapshotId": %s,\n' "$(json_str "${SNAPSHOT_ID:-}")"
    printf '  "serverBuildId": %s%s\n' "$(json_str "${SERVER_BUILD_ID:-}")" "${extra:+,}"
    [[ -n "$extra" ]] && printf '  %s\n' "$extra"
    printf '}\n'
  } >"$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }
  chmod 0644 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$file" 2>/dev/null || rm -f "$tmp"
}

# Print a restic snapshot id (short) for the latest snapshot, or empty.
restic_last_snapshot_id() {
  restic snapshots --latest 1 --json 2>/dev/null | sed -n 's/.*"short_id":"\([^"]*\)".*/\1/p' | head -1
}