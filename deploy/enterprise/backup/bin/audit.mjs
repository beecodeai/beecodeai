#!/usr/bin/env node
// Audit for the BeeCodeAI enterprise backup drill.
//   --dump <file>              verify pg_restore TOC (+ sha256 vs manifest)
//   --attachments <dir>        count files/bytes (+ compare vs manifest)
//   --manifest <file>          MANIFEST.json captured by backup.sh
//   --source-pg <container>    live PostgreSQL container
//   --target-pg <container>    restored PostgreSQL container (row-count compare)
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

function arg(name, def) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : def
}
function fail(msg) {
  console.error('AUDIT FAIL: ' + msg)
  process.exit(1)
}
function run(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8' })
}

const dump = arg('--dump')
const att = arg('--attachments')
const manifestPath = arg('--manifest')
const sourcePg = arg('--source-pg')
const targetPg = arg('--target-pg')
const db = arg('--db', 'beecodeai')
const user = arg('--user', 'beecodeai')
const pgImage = arg('--pg-image', 'postgres:17.11-bookworm')
const report = []

if (dump) {
  if (!existsSync(dump)) fail('dump not found: ' + dump)
  const r = run('docker', ['run', '--rm', '-v', dirname(dump) + ':/d:ro', pgImage, 'pg_restore', '--list', '/d/' + basename(dump)])
  if (r.error || r.status !== 0) fail('pg_restore --list failed: ' + (r.stderr || String(r.error)))
  const tables = r.stdout.split('\n').filter((l) => l.includes(' TABLE DATA ')).length
  report.push('dump TABLE DATA entries: ' + tables)
}

let manifest = null
if (manifestPath) {
  if (!existsSync(manifestPath)) fail('manifest not found: ' + manifestPath)
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
}

if (dump && manifest && manifest.db && manifest.db.sha256) {
  const h = run('sha256sum', [dump])
  if (h.status !== 0) fail('sha256sum failed')
  const got = (h.stdout || '').split(/\s+/)[0]
  if (got !== manifest.db.sha256) fail('dump sha256 differs from manifest')
  report.push('dump sha256 matches manifest')
}

if (att) {
  if (!existsSync(att)) fail('attachments dir not found: ' + att)
  let files = 0
  let bytes = 0
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) { files += 1; bytes += statSync(p).size }
    }
  }
  walk(att)
  report.push('attachments: files=' + files + ' bytes=' + bytes)
  if (manifest && manifest.attachments && (manifest.attachments.files !== files || manifest.attachments.bytes !== bytes)) {
    fail('attachments differ from manifest: ' + JSON.stringify(manifest.attachments))
  }
}

function psql(pg, sql) {
  const r = run('docker', ['exec', pg, 'psql', '-U', user, '-d', db, '-Atqc', sql])
  if (r.status !== 0) fail('psql on ' + pg + ' failed: ' + (r.stderr || '').trim())
  return r.stdout.trim()
}

if (sourcePg && targetPg) {
  const tables = psql(sourcePg, "select tablename from pg_tables where schemaname='public' order by 1")
    .split('\n').filter(Boolean)
  let mismatches = 0
  for (const t of tables) {
    const q = 'select count(*) from "' + t + '"'
    const a = psql(sourcePg, q)
    const b = psql(targetPg, q)
    if (a !== b) { report.push('MISMATCH ' + t + ': source=' + a + ' target=' + b); mismatches += 1 }
  }
  report.push('tables compared: ' + tables.length + ', mismatches: ' + mismatches)
  if (mismatches > 0) fail('row-count mismatch')
}

console.log('AUDIT OK')
for (const line of report) console.log('  - ' + line)
