import assert from 'node:assert/strict'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const root = resolve('deploy/enterprise/backup')
const bin = join(root, 'bin')
const entry = join(bin, 'beecodeai-backup')
const python = process.env.PYTHON || 'python3'

const tempDirs = []
function tempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	tempDirs.push(dir)
	return dir
}

process.on('exit', () => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function runEntry(args, opts = {}) {
	return spawnSync(python, ['-B', entry, ...args], { encoding: 'utf8', ...opts })
}

function runPython(lines, args = [], opts = {}) {
	return spawnSync(python, ['-B', '-c', lines.join('\n'), ...args], { encoding: 'utf8', ...opts })
}

function statusRecord(statusDir) {
	const months = readdirSync(statusDir)
	const files = readdirSync(join(statusDir, months[0]))
	return JSON.parse(readFileSync(join(statusDir, months[0], files[0]), 'utf8'))
}

test('python engine files exist and the entry points are executable', () => {
	for (const name of ['core', 'backup', 'restore', 'drill', 'check', 'audit', 'cli']) {
		assert.equal(statSync(join(bin, 'engine', name + '.py')).isFile(), true, name + '.py missing')
	}
	assert.notEqual(statSync(entry).mode & 0o111, 0, 'beecodeai-backup not executable')
	assert.notEqual(statSync(join(root, 'install.py')).mode & 0o111, 0, 'install.py not executable')
	for (const name of readdirSync(bin)) {
		assert.equal(name.endsWith('.sh'), false, 'legacy shell script still present: ' + name)
	}
	for (const unit of ['beecodeai-backup.service', 'beecodeai-restore-drill.service']) {
		const text = readFileSync(join(root, 'systemd', unit), 'utf8')
		assert.match(text, /ExecStart=\/opt\/beecodeai\/backup\/bin\/beecodeai-backup /)
	}
	assert.equal(existsSync(join(root, 'systemd', 'beecodeai-restic-check.service')), false)
	assert.equal(existsSync(join(root, 'systemd', 'beecodeai-restic-check.timer')), false)
})

test('drill uses no credentials and check always reads full data (task 43870)', () => {
	const drill = readFileSync(join(bin, 'engine', 'drill.py'), 'utf8')
	assert.doesNotMatch(drill, /DRILL_TOKEN|DRILL_EMAIL|DRILL_PASSWORD|smoke_credentials_missing|auth\/login/)
	const check = readFileSync(join(bin, 'engine', 'check.py'), 'utf8')
	assert.doesNotMatch(check, /--full|CHECK_SUBSET|read-data-subset/)
	assert.match(check, /\["restic", "check", "--read-data"\]/)
	const service = readFileSync(join(root, 'systemd', 'beecodeai-restore-drill.service'), 'utf8')
	assert.doesNotMatch(service, /drill\.env/)
	const install = readFileSync(join(root, 'install.py'), 'utf8')
	assert.doesNotMatch(install, /DRILL_TOKEN|drill\.env/)
	assert.doesNotMatch(install, /beecodeai-restic-check/)
	const envExample = readFileSync(join(root, 'config', 'backup.env.example'), 'utf8')
	assert.doesNotMatch(envExample, /CHECK_SUBSET/)
})

test('all engine modules import cleanly', () => {
	const r = runPython(
		[
			'import sys',
			'sys.path.insert(0, sys.argv[1])',
			'import engine.cli, engine.backup, engine.restore, engine.drill, engine.check, engine.audit, engine.core',
			'print("imports-ok")',
		],
		[bin],
	)
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /imports-ok/)
})

test('status records keep the frozen contract and filename shapes', () => {
	const statusDir = tempDir('bcai-status-')
	const r = runPython(
		[
			'import sys, json',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core',
			'status_dir = sys.argv[2]',
			"p1 = core.write_status_record(status_dir, kind='backup', run_id='20260101T000000Z-12345', started_at='2026-01-01T00:00:00Z', result='success', error_code='dry_run', deployment='prod', db_dump_bytes=42, attachments_bytes=7, repo_total_bytes=99, snapshot_id='abcdef12', server_build_id='20261005073121-905d766dcd48')",
			"p2 = core.write_status_record(status_dir, kind='drill', run_id='', started_at='2026-01-01T00:00:00Z', result='failure', error_code='unknown', deployment='prod', extra={'rtoMs': 123})",
			'print(json.dumps({"p1": p1, "p2": p2}))',
		],
		[bin, statusDir],
	)
	assert.equal(r.status, 0, r.stderr)
	const paths = JSON.parse(r.stdout.trim())
	assert.match(basename(paths.p1), /^\d{8}T\d{6}Z-20260101T000000Z-12345\.json$/)
	assert.match(basename(paths.p2), /^\d{8}T\d{6}Z-\d+\.json$/)

	const rec = JSON.parse(readFileSync(paths.p1, 'utf8'))
	assert.equal(rec.schema, 1)
	assert.equal(rec.kind, 'backup')
	assert.equal(rec.runId, '20260101T000000Z-12345')
	assert.equal(rec.result, 'success')
	assert.equal(rec.errorCode, 'dry_run')
	assert.equal(rec.deployment, 'prod')
	assert.equal(rec.dbDumpBytes, 42)
	assert.equal(rec.attachmentsBytes, 7)
	assert.equal(rec.repoTotalBytes, 99)
	assert.equal(rec.snapshotId, 'abcdef12')
	assert.equal(rec.serverBuildId, '20261005073121-905d766dcd48')

	const rec2 = JSON.parse(readFileSync(paths.p2, 'utf8'))
	assert.equal(rec2.kind, 'drill')
	assert.equal(rec2.rtoMs, 123)

	const months = readdirSync(statusDir)
	assert.equal(months.length, 1)
	assert.match(months[0], /^\d{4}-\d{2}$/)
	assert.equal(statSync(paths.p1).mode & 0o777, 0o644)
	assert.equal(statSync(join(statusDir, months[0])).mode & 0o777, 0o755)
	assert.equal(readdirSync(join(statusDir, months[0])).includes('enabled.json'), false)
})

test('restore refuses the live deployment code', () => {
	const dir = tempDir('bcai-restore-')
	const cfg = join(dir, 'backup.env')
	writeFileSync(cfg, 'BEECODEAI_BACKUP_DEPLOYMENT=prod\n')
	const r = runEntry(
		['restore', '--deployment', 'prod', '--data-dir', join(dir, 'x'), '--target-port', '19999'],
		{ env: { ...process.env, BEECODEAI_BACKUP_ENV_FILE: cfg } },
	)
	assert.equal(r.status, 2)
	assert.match(r.stdout + r.stderr, /refusing live deployment code/)
})

test('restore data-dir validation refuses paths outside the backup tree', () => {
	const dir = tempDir('bcai-datadir-')
	const r = runPython(
		[
			'import sys, json, os',
			'sys.path.insert(0, sys.argv[1])',
			'from engine.restore import validate_data_dir',
			'out = validate_data_dir(sys.argv[2], False)',
			'inside = validate_data_dir("/var/lib/beecodeai-backup/nonexistent-bcai-test", False)',
			'print(json.dumps({"out": out, "inside": inside}))',
		],
		[bin, dir],
	)
	assert.equal(r.status, 0, r.stderr)
	const result = JSON.parse(r.stdout.trim())
	assert.equal(result.out, null)
	assert.equal(result.inside, '/var/lib/beecodeai-backup/nonexistent-bcai-test')
})

test('audit compares attachments and bytes against the manifest', () => {
	const dir = tempDir('bcai-audit-')
	const att = join(dir, 'attachments')
	mkdirSync(join(att, 'sub'), { recursive: true })
	writeFileSync(join(att, 'a.bin'), 'x'.repeat(100))
	writeFileSync(join(att, 'sub', 'b.bin'), 'y'.repeat(200))
	const files = Number(
		spawnSync('bash', ['-c', 'find ' + JSON.stringify(att) + ' -type f | wc -l'], { encoding: 'utf8' }).stdout.trim(),
	)
	const bytes = Number(
		spawnSync('bash', ['-c', "du -sb " + JSON.stringify(att) + " | awk '{print $1}'"], { encoding: 'utf8' }).stdout.trim(),
	)
	const manifest = join(dir, 'MANIFEST.json')
	writeFileSync(manifest, JSON.stringify({ schema: 1, attachments: { files, bytes } }))

	const ok = runEntry(['audit', '--manifest', manifest, '--attachments', att])
	assert.equal(ok.status, 0, ok.stderr)
	assert.match(ok.stdout, /AUDIT OK/)

	writeFileSync(join(att, 'c.bin'), 'z')
	const bad = runEntry(['audit', '--manifest', manifest, '--attachments', att])
	assert.notEqual(bad.status, 0)
	assert.match(bad.stderr, /AUDIT FAIL/)
})

test('config parser follows the EnvironmentFile subset', () => {
	const dir = tempDir('bcai-config-')
	const cfg = join(dir, 'backup.env')
	writeFileSync(
		cfg,
		['# comment', '; comment2', 'A=1', 'B="two words"', "C='single'", 'export D=4', 'EMPTY=', 'NOEQ'].join('\n') + '\n',
	)
	const r = runPython(
		[
			'import sys, json',
			'sys.path.insert(0, sys.argv[1])',
			'from engine.core import parse_env_file',
			'print(json.dumps(parse_env_file(sys.argv[2])))',
		],
		[bin, cfg],
	)
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(JSON.parse(r.stdout.trim()), { A: '1', B: 'two words', C: 'single', D: '4', EMPTY: '' })
})

test('backup argument errors still write a failure/config status record', () => {
	const dir = tempDir('bcai-argerr-')
	const statusDir = join(dir, 'status')
	mkdirSync(statusDir, { recursive: true })
	const cfg = join(dir, 'backup.env')
	writeFileSync(cfg, 'BEECODEAI_BACKUP_DEPLOYMENT=prod\nBEECODEAI_BACKUP_STATUS_DIR=' + statusDir + '\n')
	const r = runEntry(['backup', '--bogus'], { env: { ...process.env, BEECODEAI_BACKUP_ENV_FILE: cfg } })
	assert.equal(r.status, 1, r.stderr)
	const months = readdirSync(statusDir)
	const files = readdirSync(join(statusDir, months[0]))
	assert.equal(files.length, 1)
	const rec = JSON.parse(readFileSync(join(statusDir, months[0], files[0]), 'utf8'))
	assert.equal(rec.kind, 'backup')
	assert.equal(rec.result, 'failure')
	assert.equal(rec.errorCode, 'config')
})

test('check/restore-drill usage errors exit 2 without a status record', () => {
	for (const command of ['check', 'restore-drill']) {
		const r = runEntry([command, '--bogus'])
		assert.equal(r.status, 2, command + ' should exit 2, got ' + r.status)
	}
})

test('check/restore-drill write failure/config when the config is unreadable', () => {
	for (const command of ['check', 'restore-drill']) {
		const statusDir = tempDir('bcai-nocfg-status-')
		const r = runEntry([command], {
			env: {
				...process.env,
				BEECODEAI_BACKUP_ENV_FILE: join(tempDir('bcai-nocfg-'), 'missing.env'),
				BEECODEAI_BACKUP_STATUS_DIR: statusDir,
			},
		})
		assert.equal(r.status, 1, command + ' stderr: ' + r.stderr)
		const rec = statusRecord(statusDir)
		assert.equal(rec.kind, command === 'check' ? 'check' : 'drill')
		assert.equal(rec.result, 'failure')
		assert.equal(rec.errorCode, 'config')
		if (command === 'restore-drill') assert.equal(rec.rtoMs, 0)
	}
})

test('audit accepts an empty tables map (empty database)', () => {
	const dir = tempDir('bcai-audit-empty-')
	const fakebin = join(dir, 'fakebin')
	mkdirSync(fakebin, { recursive: true })
	writeFileSync(join(fakebin, 'docker'), '#!/bin/bash\nif [ "$1" = "exec" ]; then echo "{}"; exit 0; fi\nexit 0\n', { mode: 0o755 })
	const manifest = join(dir, 'MANIFEST.json')
	writeFileSync(manifest, JSON.stringify({ schema: 1, tables: {} }))
	const r = runEntry(['audit', '--manifest', manifest, '--target-pg', 'pg'], {
		env: { ...process.env, PATH: fakebin + ':' + process.env.PATH },
	})
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /AUDIT OK/)
})

test('table-count query failure maps to unknown (shell parity)', () => {
	const dir = tempDir('bcai-count-')
	const fakebin = join(dir, 'fakebin')
	mkdirSync(fakebin, { recursive: true })
	writeFileSync(join(fakebin, 'docker'), '#!/bin/bash\nexit 1\n', { mode: 0o755 })
	const r = runPython(
		[
			'import sys',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import backup, core',
			'cfg = core.Config("/nonexistent", {"BEECODEAI_BACKUP_PG_CONTAINER": "pg", "BEECODEAI_BACKUP_DB_USER": "u", "BEECODEAI_BACKUP_DB": "d"})',
			'try:',
			'    backup.count_tables(cfg)',
			'    print("no-raise")',
			'except core.EngineError as e:',
			'    print("code=" + e.code)',
		],
		[bin],
		{ env: { ...process.env, PATH: fakebin + ':' + process.env.PATH } },
	)
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /code=unknown/)
})

test('backup status directory is created (self-heal) and failure is loud', () => {
	const dir = tempDir('bcai-statusdir-')
	const target = join(dir, 'nested', 'status')
	const r = runPython(
		[
			'import sys',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core',
			'core.ensure_status_dir(sys.argv[2])',
			'import os',
			'print("created=" + str(os.path.isdir(sys.argv[2])))',
			'try:',
			'    core.ensure_status_dir("/etc/hostname/bcai-nope")',
			'    print("second-no-raise")',
			'except core.EngineError as e:',
			'    print("second-code=" + e.code)',
		],
		[bin, target],
	)
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /created=True/)
	assert.match(r.stdout, /second-code=unknown/)
})

test('installer fails loud when systemctl enable/daemon-reload fails', () => {
	const dir = tempDir('bcai-install-')
	const fakebin = join(dir, 'fakebin')
	mkdirSync(fakebin, { recursive: true })
	writeFileSync(join(fakebin, 'systemctl'), '#!/bin/bash\nexit 1\n', { mode: 0o755 })
	const r = runPython(
		[
			'import importlib.util, sys',
			'spec = importlib.util.spec_from_file_location("installer", sys.argv[1])',
			'mod = importlib.util.module_from_spec(spec)',
			'spec.loader.exec_module(mod)',
			'for name in ("enable_timers", "daemon_reload"):',
			'    try:',
			'        getattr(mod, name)()',
			'        print(name + "=no-raise")',
			'    except mod.InstallError:',
			'        print(name + "=InstallError")',
		],
		[join(root, 'install.py')],
		{ env: { ...process.env, PATH: fakebin + ':' + process.env.PATH } },
	)
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /enable_timers=InstallError/)
	assert.match(r.stdout, /daemon_reload=InstallError/)
})
