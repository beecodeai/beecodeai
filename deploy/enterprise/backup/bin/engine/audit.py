"""Audit for the BeeCodeAI enterprise backup drill (no host Node dependency).

Checks: pg_restore TOC presence + dump sha256 vs MANIFEST, attachment
file/byte counts vs MANIFEST, and restored per-table row counts vs MANIFEST.
Row counts are compared to MANIFEST (backup-time), never to the live DB.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

from .core import count_regular_files, du_sb, sha256_file

TABLES_SQL = (
    "select coalesce(jsonb_object_agg(tablename, c), '{}'::jsonb)::text from "
    "(select tablename, (xpath('/row/c/text()', query_to_xml(format('select count(*)::int as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::int as c from pg_tables where schemaname='public') s"
)


class AuditError(Exception):
    pass


def run(dump=None, attachments=None, manifest=None, target_pg=None, db="beecodeai", user="beecodeai", pg_image="postgres:17.11-bookworm"):
    def fail(message):
        raise AuditError(message)

    def note(message):
        print(f"  - {message}")

    db_sha = None
    att_files = None
    att_bytes = None
    tables = None

    if dump:
        if not os.path.isfile(dump):
            fail(f"dump not found: {dump}")
        directory = os.path.dirname(os.path.abspath(dump))
        base = os.path.basename(dump)
        result = subprocess.run(
            ["docker", "run", "--rm", "-v", f"{directory}:/d:ro", pg_image, "pg_restore", "--list", f"/d/{base}"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        if result.returncode != 0:
            fail("pg_restore --list failed")
        toc = (result.stdout or b"").decode("utf-8", "replace")
        note(f"dump TABLE DATA entries: {toc.count(' TABLE DATA ')}")

    if manifest:
        if not os.path.isfile(manifest):
            fail(f"manifest not found: {manifest}")
        try:
            with open(manifest, "r", encoding="utf-8") as handle:
                document = json.load(handle)
        except (OSError, ValueError):
            fail(f"manifest is not valid JSON: {manifest}")
        db_sha = (document.get("db") or {}).get("sha256")
        att = document.get("attachments") or {}
        att_files = att.get("files")
        att_bytes = att.get("bytes")
        tables = document.get("tables")

    if dump and db_sha:
        got = sha256_file(dump)
        if got != db_sha:
            fail("dump sha256 differs from manifest")
        note("dump sha256 matches manifest")

    if attachments:
        if not os.path.isdir(attachments):
            fail(f"attachments dir not found: {attachments}")
        files = count_regular_files(attachments)
        bytes_ = du_sb(attachments)
        note(f"attachments: files={files} bytes={bytes_}")
        if att_files is not None and att_files != files:
            fail("attachments file count differs from manifest")
        if att_bytes is not None and att_bytes != bytes_:
            fail("attachments bytes differ from manifest")

    if target_pg:
        if not manifest:
            fail("--target-pg needs --manifest")
        if tables is None:
            fail("manifest has no tables counts")
        result = subprocess.run(
            ["docker", "exec", target_pg, "psql", "-U", user, "-d", db, "-Atqc", TABLES_SQL],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        if result.returncode != 0:
            fail("cannot read restored table counts")
        got = json.loads((result.stdout or b"").decode("utf-8").strip())
        if got != tables:
            print(f"MISMATCH manifest={json.dumps(tables)}", file=sys.stderr)
            print(f"MISMATCH restored={json.dumps(got)}", file=sys.stderr)
            fail("restored per-table counts differ from manifest")
        note(f"restored per-table counts match manifest ({len(tables)} tables)")

    print("AUDIT OK")


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="beecodeai-backup audit", add_help=True)
    parser.add_argument("--dump")
    parser.add_argument("--attachments")
    parser.add_argument("--manifest")
    parser.add_argument("--target-pg")
    parser.add_argument("--db", default="beecodeai")
    parser.add_argument("--user", default="beecodeai")
    parser.add_argument("--pg-image", default="postgres:17.11-bookworm")
    return parser


def main(argv):
    args = _build_arg_parser().parse_args(argv)
    try:
        run(
            dump=args.dump, attachments=args.attachments, manifest=args.manifest,
            target_pg=args.target_pg, db=args.db, user=args.user, pg_image=args.pg_image,
        )
        return 0
    except AuditError as exc:
        print(f"AUDIT FAIL: {exc}", file=sys.stderr)
        return 1
