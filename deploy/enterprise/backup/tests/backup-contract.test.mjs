import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const root = resolve('deploy/enterprise/backup')
const bin = join(root, 'bin')

function shellCheck(file) {
  const r = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
  assert.equal(r.status, 0, file + ' syntax error: ' + r.stderr)
}

test('expected files exist and are executable', () => {
  for (const name of ['backup.sh', 'restore.sh', 'restore-drill.sh', 'restic-check.sh', 'usb.sh', 'lib.sh']) {
    const p = join(bin, name)
    assert.equal(statSync(p).isFile(), true, name + ' missing')
    assert.notEqual(statSync(p).mode & 0o111, 0, name + ' not executable')
  }
  assert.equal(statSync(join(bin, 'audit.sh')).isFile(), true)
  assert.equal(statSync(join(root, 'install.sh')).isFile(), true)
  for (const u of readdirSync(join(root, 'systemd'))) assert.match(u, /\.(service|timer)$/)
})

test('all shell scripts pass bash -n', () => {
  for (const name of readdirSync(bin)) if (name.endsWith('.sh')) shellCheck(join(bin, name))
  shellCheck(join(root, 'install.sh'))
})

test('write_status emits the frozen status contract', () => {
  const statusDir = mkdtempSync(join(tmpdir(), 'backup-status-'))
  try {
    const script = [
      'set -euo pipefail',
      'HERE="$1"; STATUS="$2"',
      '. "$HERE/lib.sh"',
      'BEECODEAI_BACKUP_STATUS_DIR="$STATUS"',
      'BEECODEAI_BACKUP_DEPLOYMENT=prod',
      'RUN_ID=TESTRUN-1',
      'STARTED_AT=2026-01-01T00:00:00Z',
      'STATUS_KIND=backup',
      'DB_DUMP_BYTES=42',
      'ATTACHMENTS_BYTES=7',
      'REPO_TOTAL_BYTES=99',
      'SNAPSHOT_ID=abcdef12',
      'SERVER_BUILD_ID=20261005073121-905d766dcd48',
      'write_status success ""',
    ].join('\n')
    const r = spawnSync('bash', ['-c', script, 'bash', bin, statusDir], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const months = readdirSync(statusDir)
    assert.equal(months.length, 1)
    assert.match(months[0], /^\d{4}-\d{2}$/)
    const files = readdirSync(join(statusDir, months[0])).filter((f) => f.endsWith('.json'))
    assert.equal(files.length, 1)
    const rec = JSON.parse(readFileSync(join(statusDir, months[0], files[0]), 'utf8'))
    assert.equal(rec.schema, 1)
    assert.equal(rec.kind, 'backup')
    assert.equal(rec.runId, 'TESTRUN-1')
    assert.equal(rec.result, 'success')
    assert.equal(rec.dbDumpBytes, 42)
    assert.equal(rec.attachmentsBytes, 7)
    assert.equal(rec.snapshotId, 'abcdef12')
    // the marker file must never be produced by write_status
    assert.equal(files.includes('enabled.json'), false)
  } finally {
    rmSync(statusDir, { recursive: true, force: true })
  }
})

test('restore.sh refuses the live deployment code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-restore-'))
  try {
    const cfg = join(dir, 'backup.env')
    writeFileSync(cfg, 'BEECODEAI_BACKUP_DEPLOYMENT=prod\nBEECODEAI_BACKUP_STAGE_DIR=/var/lib/beecodeai-backup/stage\n')
    const r = spawnSync('bash', [join(bin, 'restore.sh'), '--deployment', 'prod', '--data-dir', join(dir, 'x'), '--target-port', '19999'], {
      encoding: 'utf8',
      env: { ...process.env, BEECODEAI_BACKUP_ENV_FILE: cfg },
    })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr + r.stdout, /refusing live deployment code/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backup.sh never stages docker-compose.yaml or server-artifacts', () => {
  const src = readFileSync(join(bin, 'backup.sh'), 'utf8')
  assert.doesNotMatch(src, /docker-compose\.yaml/)
  assert.doesNotMatch(src, /server-artifacts.*STAGE/)
  assert.match(src, /scan_secrets/)
  assert.match(src, /trap cleanup EXIT/)
})
test('R10: drill audits against the backup manifest, not the live DB', () => {
  const backup = readFileSync(join(bin, 'backup.sh'), 'utf8')
  const audit = readFileSync(join(bin, 'audit.sh'), 'utf8')
  const drill = readFileSync(join(bin, 'restore-drill.sh'), 'utf8')
  assert.match(backup, /jsonb_object_agg/)
  assert.match(backup, /"tables": \$TABLES_JSON/)
  assert.match(audit, /"tables": \{[^}]*\}/)
  assert.doesNotMatch(audit, /--source-pg/)
  assert.match(drill, /rtoMs/)
  assert.match(drill, /smoke_credentials_missing/)
})