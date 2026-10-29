"""Audit for the BeeCodeAI enterprise backup drill (no host Node dependency).

Checks: pg_restore TOC presence + dump sha256 vs MANIFEST, attachment
file/byte counts vs MANIFEST, deploy.env sha, Gitea (repositories + database
dump + instance files) vs MANIFEST, and restored per-table row counts.
Row counts are compared to MANIFEST (backup-time), never to the live DB.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

from .core import count_regular_files, du_sb, sha256_file
from .gitea import count_bare_repos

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
    deploy_env = None
    gitea = {}
    stage_dir = ""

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
        deploy_env = document.get("deployEnv")
        gitea = document.get("gitea") or {}
        stage_dir = os.path.dirname(os.path.abspath(manifest))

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

    if stage_dir and deploy_env:
        relative = deploy_env.get("file") or "deploy.env"
        path = os.path.join(stage_dir, relative)
        if not os.path.isfile(path):
            fail(f"deploy.env not found: {path}")
        if deploy_env.get("bytes") is not None and os.path.getsize(path) != deploy_env["bytes"]:
            fail("deploy.env bytes differ from manifest")
        if deploy_env.get("sha256") and sha256_file(path) != deploy_env["sha256"]:
            fail("deploy.env sha256 differs from manifest")
        note("deploy.env matches manifest")

    if stage_dir and gitea.get("present") is True:
        repos = gitea.get("repos") or {}
        repos_dir = os.path.join(stage_dir, "gitea", "git", "repositories")
        if not os.path.isdir(repos_dir):
            fail(f"gitea repositories not found: {repos_dir}")
        repos_files = count_regular_files(repos_dir)
        repos_bytes = du_sb(repos_dir)
        repos_count = count_bare_repos(repos_dir)
        note(
            f"gitea repositories: files={repos_files} bytes={repos_bytes} repos={repos_count}"
        )
        if repos.get("files") is not None and repos["files"] != repos_files:
            fail("gitea repository file count differs from manifest")
        if repos.get("bytes") is not None and repos["bytes"] != repos_bytes:
            fail("gitea repository bytes differ from manifest")
        if repos.get("count") is not None and repos["count"] != repos_count:
            fail("gitea repository count differs from manifest")

        database = gitea.get("db") or {}
        relative = database.get("file") or "gitea-db.dump"
        dump_path = os.path.join(stage_dir, relative)
        if not os.path.isfile(dump_path):
            fail(f"gitea database dump not found: {dump_path}")
        if database.get("bytes") is not None and os.path.getsize(dump_path) != database["bytes"]:
            fail("gitea database dump bytes differ from manifest")
        if database.get("sha256") and sha256_file(dump_path) != database["sha256"]:
            fail("gitea database dump sha256 differs from manifest")
        note("gitea database dump matches manifest")

        etc = gitea.get("etc") or {}
        files_sha256 = etc.get("filesSha256") or {}
        if not files_sha256:
            fail("manifest has no gitea instance file checksums")
        for relative, expected in files_sha256.items():
            path = os.path.join(stage_dir, "gitea-etc", relative)
            if not os.path.isfile(path):
                fail(f"gitea instance file not found: {path}")
            if sha256_file(path) != expected:
                fail(f"gitea instance file sha256 differs: {relative}")
        if etc.get("files") is not None and etc["files"] != len(files_sha256):
            fail("gitea instance file count differs from manifest")
        note(f"gitea instance files match manifest ({len(files_sha256)} files)")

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
