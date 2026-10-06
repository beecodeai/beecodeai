#!/usr/bin/env bash
# shellcheck disable=SC2034
# Audit for the BeeCodeAI enterprise backup drill (no host Node dependency).
#   --dump <file>            pg_restore TOC check (+ sha256 vs manifest)
#   --attachments <dir>      file/byte count (+ vs manifest)
#   --manifest <file>        MANIFEST.json captured by backup.sh
#   --source-pg <container>  live PostgreSQL container
#   --target-pg <container>  restored PostgreSQL container (row-count compare)
set -euo pipefail

DUMP=""; ATT=""; MANIFEST=""; SOURCE_PG=""; TARGET_PG=""
DB=beecodeai; PG_USER=beecodeai; PG_IMAGE=postgres:17.11-bookworm

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dump) DUMP="$2"; shift 2 ;;
    --attachments) ATT="$2"; shift 2 ;;
    --manifest) MANIFEST="$2"; shift 2 ;;
    --source-pg) SOURCE_PG="$2"; shift 2 ;;
    --target-pg) TARGET_PG="$2"; shift 2 ;;
    --db) DB="$2"; shift 2 ;;
    --user) PG_USER="$2"; shift 2 ;;
    --pg-image) PG_IMAGE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

fail() { echo "AUDIT FAIL: $*" >&2; exit 1; }
note() { echo "  - $*"; }

if [[ -n "$DUMP" ]]; then
  [[ -f "$DUMP" ]] || fail "dump not found: $DUMP"
  toc="$(docker run --rm -v "$(dirname "$DUMP"):/d:ro" "$PG_IMAGE" pg_restore --list "/d/$(basename "$DUMP")")" \
    || fail "pg_restore --list failed"
  note "dump TABLE DATA entries: $(printf '%s\n' "$toc" | grep -c ' TABLE DATA ')"
fi

DB_SHA=""; ATT_FILES=""; ATT_BYTES=""
if [[ -n "$MANIFEST" ]]; then
  [[ -f "$MANIFEST" ]] || fail "manifest not found: $MANIFEST"
  DB_SHA="$(grep -o '"sha256": "[0-9a-f]*"' "$MANIFEST" | head -1 | cut -d'"' -f4 || true)"
  att_line="$(grep '"attachments":' "$MANIFEST" | head -1 || true)"
  ATT_FILES="$(printf '%s' "$att_line" | grep -o '"files": [0-9]*' | tr -dc '0-9' || true)"
  ATT_BYTES="$(printf '%s' "$att_line" | grep -o '"bytes": [0-9]*' | tr -dc '0-9' || true)"
fi

if [[ -n "$DUMP" && -n "$DB_SHA" ]]; then
  got="$(sha256sum "$DUMP" | awk '{print $1}')"
  [[ "$got" == "$DB_SHA" ]] || fail "dump sha256 differs from manifest"
  note "dump sha256 matches manifest"
fi

if [[ -n "$ATT" ]]; then
  [[ -d "$ATT" ]] || fail "attachments dir not found: $ATT"
  files="$(find "$ATT" -type f | wc -l | tr -d ' ')"
  bytes="$(du -sb "$ATT" | awk '{print $1}')"
  note "attachments: files=$files bytes=$bytes"
  [[ -z "$ATT_FILES" || "$ATT_FILES" == "$files" ]] || fail "attachments file count differs from manifest"
  [[ -z "$ATT_BYTES" || "$ATT_BYTES" == "$bytes" ]] || fail "attachments bytes differ from manifest"
fi

if [[ -n "$SOURCE_PG" && -n "$TARGET_PG" ]]; then
  mapfile -t tables < <(docker exec "$SOURCE_PG" psql -U "$PG_USER" -d "$DB" -Atqc "select tablename from pg_tables where schemaname='public' order by 1")
  mismatches=0
  for t in "${tables[@]}"; do
    [[ -n "$t" ]] || continue
    a="$(docker exec "$SOURCE_PG" psql -U "$PG_USER" -d "$DB" -Atqc "select count(*) from \"$t\"")"
    b="$(docker exec "$TARGET_PG" psql -U "$PG_USER" -d "$DB" -Atqc "select count(*) from \"$t\"")"
    if [[ "$a" != "$b" ]]; then echo "MISMATCH $t: source=$a target=$b" >&2; mismatches=$((mismatches+1)); fi
  done
  note "tables compared: ${#tables[@]}, mismatches: $mismatches"
  [[ "$mismatches" == "0" ]] || fail "row-count mismatch"
fi

echo "AUDIT OK"