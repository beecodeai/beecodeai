#!/usr/bin/env bash
# shellcheck disable=SC2034
# Audit for the BeeCodeAI enterprise backup drill (no host Node dependency).
#   --dump <file>            pg_restore TOC check (+ sha256 vs manifest)
#   --attachments <dir>      file/byte count (+ vs manifest)
#   --manifest <file>        MANIFEST.json captured by backup.sh
#   --target-pg <container>  restored PostgreSQL container (per-table counts vs manifest)
# Row counts are compared to MANIFEST (backup-time), never to the live DB: a daily
# backup is up to 24h old by the weekly drill, so live counts would always differ.
set -euo pipefail
umask 077

DUMP=""; ATT=""; MANIFEST=""; TARGET_PG=""
DB=beecodeai; PG_USER=beecodeai; PG_IMAGE=postgres:17.11-bookworm
TABLES_SQL="select coalesce(jsonb_object_agg(tablename, c), '{}'::jsonb)::text from (select tablename, (xpath('/row/c/text()', query_to_xml(format('select count(*)::int as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::int as c from pg_tables where schemaname='public') s"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dump) DUMP="$2"; shift 2 ;;
    --attachments) ATT="$2"; shift 2 ;;
    --manifest) MANIFEST="$2"; shift 2 ;;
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

if [[ -n "$TARGET_PG" ]]; then
  [[ -n "$MANIFEST" ]] || fail "--target-pg needs --manifest"
  want="$(grep -o '"tables": {[^}]*}' "$MANIFEST" | head -1 | sed 's/^"tables": //' || true)"
  [[ -n "$want" ]] || fail "manifest has no tables counts"
  got="$(docker exec "$TARGET_PG" psql -U "$PG_USER" -d "$DB" -Atqc "$TABLES_SQL")" \
    || fail "cannot read restored table counts"
  if [[ "$got" != "$want" ]]; then
    echo "MISMATCH manifest=$want" >&2
    echo "MISMATCH restored=$got" >&2
    fail "restored per-table counts differ from manifest"
  fi
  note "restored per-table counts match manifest ($(printf '%s' "$want" | grep -o ':' | wc -l | tr -d ' ') tables)"
fi

echo "AUDIT OK"
