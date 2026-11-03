import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
	chmodSync,
	cpSync,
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
import { spawn, spawnSync } from 'node:child_process'
import test from 'node:test'

const root = resolve('deploy/installer/backup')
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

function runLines(statusDir) {
	const months = readdirSync(statusDir).filter((name) => /^\d{4}-\d{2}$/.test(name))
	const dir = join(statusDir, months[0])
	const files = readdirSync(dir)
	const raw = readFileSync(join(dir, files[0]), 'utf8')
	return raw
		.trim()
		.split('\n')
		.filter((line) => line !== '')
		.map((line) => JSON.parse(line))
}

function finishedRecord(statusDir) {
	return runLines(statusDir).find((line) => line.event === 'run_finished')
}

test('python engine files exist and the entry points are executable', () => {
	for (const name of ['core', 'backup', 'gitea', 'restore', 'drill', 'check', 'audit', 'cli']) {
		assert.equal(statSync(join(bin, 'engine', name + '.py')).isFile(), true, name + '.py missing')
	}
	assert.notEqual(statSync(entry).mode & 0o111, 0, 'beecodeai-backup not executable')
	assert.notEqual(statSync(join(root, 'install.py')).mode & 0o111, 0, 'install.py not executable')
	for (const name of readdirSync(bin)) {
		assert.equal(name.endsWith('.sh'), false, 'legacy shell script still present: ' + name)
	}
	for (const unit of ['beecodeai-backup.service', 'beecodeai-restore-drill.service']) {
		const text = readFileSync(join(root, 'systemd', unit), 'utf8')
		assert.match(text, /ExecStart=__PREFIX__\/bin\/beecodeai-backup /)
		assert.match(text, /EnvironmentFile=\/etc\/beecodeai\/backup-__DEPLOYMENT__\.env/)
	}
	assert.equal(existsSync(join(root, 'systemd', 'beecodeai-restic-check.service')), false)
	assert.equal(existsSync(join(root, 'systemd', 'beecodeai-restic-check.timer')), false)
	const backupUnit = readFileSync(join(root, 'systemd', 'beecodeai-backup.service'), 'utf8')
	assert.match(
		backupUnit,
		/ExecStopPost=__PREFIX__\/bin\/beecodeai-backup resume-gitea/,
		'backup service must restart Gitea after SIGKILL/OOM',
	)
	const resumeUnit = readFileSync(
		join(root, 'systemd', 'beecodeai-backup-gitea-resume.service'),
		'utf8',
	)
	assert.match(resumeUnit, /After=docker\.service/)
	assert.match(resumeUnit, /WantedBy=multi-user\.target/)
	assert.match(resumeUnit, /ExecStart=__PREFIX__\/bin\/beecodeai-backup resume-gitea/)
	const envExample = readFileSync(join(root, 'config', 'backup.env.example'), 'utf8')
	assert.match(envExample, /BEECODEAI_BACKUP_STATUS_DIR=\/var\/lib\/beecodeai-backup\/status\/__DEPLOYMENT__/)
	assert.doesNotMatch(envExample, /CHECK_SUBSET/)
	assert.doesNotMatch(envExample, /BEECODEAI_BACKUP_KEY_/)
	assert.match(envExample, /BEECODEAI_BACKUP_GITEA_CONTAINER=/)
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

test('data repo snapshot id comes from the backup summary, not a snapshots --latest query', () => {
	const r = runPython(
		[
			"import sys, json",
			"sys.path.insert(0, sys.argv[1])",
			"from engine import backup, core",
			"captured = {}",
			"class FakeResult:",
			"    def __init__(self, stdout):",
			"        self.returncode = 0",
			"        self.stdout = stdout",
			"def fake_run(cmd, **kwargs):",
			"    captured['cmd'] = cmd",
			"    summary = json.dumps({'message_type': 'summary', 'snapshot_id': '3e47cc6f' + 'd' * 56})",
			"    return FakeResult((json.dumps({'message_type': 'status'}) + chr(10) + summary + chr(10)).encode())",
			"backup.subprocess.run = fake_run",
			"cfg = core.Config('/nonexistent', {'BEECODEAI_BACKUP_RESTIC_REPOSITORY': '/tmp/repo', 'BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE': '/tmp/pass'})",
			"print(json.dumps({'id': backup.restic_backup_data(cfg, '/stage/prod', 'prod'), 'cmd': captured['cmd']}))",
		],
		[bin],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.equal(out.id, '3e47cc6f')
	assert.ok(out.cmd.includes('--json'), 'restic backup must run with --json')
	assert.equal(out.cmd.includes('--latest'), false)
	assert.equal(out.cmd.includes('snapshots'), false)
	const source = readFileSync(join(bin, 'engine', 'backup.py'), 'utf8')
	assert.doesNotMatch(source, /restic_last_snapshot_id|"snapshots", "--latest"/)
})

test('parse_backup_snapshot_id reads the last summary and truncates to the short id', () => {
	const r = runPython(
		[
			"import sys, json",
			"sys.path.insert(0, sys.argv[1])",
			"from engine import backup",
			"out = (json.dumps({'message_type': 'status'}) + chr(10) + json.dumps({'message_type': 'summary', 'snapshot_id': '3e47cc6f' + 'd' * 56}) + chr(10)).encode()",
			"print(json.dumps({'id': backup.parse_backup_snapshot_id(out), 'empty': backup.parse_backup_snapshot_id(b'')}))",
		],
		[bin],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.equal(out.id, '3e47cc6f')
	assert.equal(out.empty, '')
})

test('status JSONL keeps the event contract, heartbeat and single-timestamp file name', () => {
	const statusDir = tempDir('bcai-status-')
	const r = runPython(
		[
			'import sys, json, time',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core',
			'core.STATUS_HEARTBEAT_SECONDS = 0.1',
			"sl = core.StatusLog(sys.argv[2], 'prod', 'backup', core.new_run_id())",
			'sl.start()',
			"sl.phase('db_dump')",
			'time.sleep(0.25)',
			"sl.phase('data_repo')",
			"sl.finish(result='success', errorCode='', errorMessage='', durationMs=1234, dbDumpBytes=10, attachmentsBytes=2, repoTotalBytes=99, dataSnapshotId='abcdef12', serverBuildId='b1')",
			"print(json.dumps({'path': sl.path, 'failed': sl.failed}))",
		],
		[bin, statusDir],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.equal(out.failed, false)
	assert.match(basename(out.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.jsonl$/)
	const lines = runLines(statusDir)
	assert.equal(lines[0].event, 'run_started')
	assert.equal(lines[0].schema, 1)
	assert.equal(lines[0].deployment, 'prod')
	assert.equal(lines[0].kind, 'backup')
	const phases = lines.filter((line) => line.event === 'run_phase').map((line) => line.phase)
	assert.ok(phases.includes('db_dump'), 'phase event missing')
	assert.ok(phases.filter((phase) => phase === 'db_dump').length >= 2, 'heartbeat should repeat a phase')
	const last = lines[lines.length - 1]
	assert.equal(last.event, 'run_finished')
	assert.equal(last.result, 'success')
	assert.equal(last.durationMs, 1234)
	assert.equal(last.dataSnapshotId, 'abcdef12')
	assert.equal(last.serverBuildId, 'b1')
	const months = readdirSync(statusDir)
	assert.equal(months.length, 1)
	assert.match(months[0], /^\d{4}-\d{2}$/)
	assert.equal(statSync(out.path).mode & 0o777, 0o644)
	assert.equal(readdirSync(join(statusDir, months[0])).includes('enabled.json'), false)
})

test('drill run_finished carries recoveryDurationMs', () => {
	const statusDir = tempDir('bcai-drill-')
	const r = runPython(
		[
			'import sys',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core',
			"run = core.Run('drill', core.Config('/nonexistent', {'BEECODEAI_BACKUP_DEPLOYMENT': 'prod', 'BEECODEAI_BACKUP_STATUS_DIR': sys.argv[2]}))",
			'run.start_status()',
			'run.recovery_duration_ms = 4200',
			"run.result = 'success'; run.error_code = ''",
			'run.finalize()',
		],
		[bin, statusDir],
	)
	assert.equal(r.status, 0, r.stderr)
	const rec = finishedRecord(statusDir)
	assert.equal(rec.kind, 'drill')
	assert.equal(rec.recoveryDurationMs, 4200)
})

test('dry-run writes no status file', () => {
	const dir = tempDir('bcai-dryrun-')
	const statusDir = join(dir, 'status')
	const cfg = join(dir, 'backup.env')
	writeFileSync(cfg, 'BEECODEAI_BACKUP_DEPLOYMENT=prod\nBEECODEAI_BACKUP_STATUS_DIR=' + statusDir + '\n')
	runEntry(['backup', '--dry-run'], { env: { ...process.env, BEECODEAI_BACKUP_ENV_FILE: cfg } })
	assert.equal(existsSync(statusDir), false)
})

test('installer keeps enabledAt on repeated enable and renders templates', () => {
	const dir = tempDir('bcai-enabled-')
	const r = runPython(
		[
			'import importlib.util, sys, json, time',
			'spec = importlib.util.spec_from_file_location("installer", sys.argv[1])',
			'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
			"mod.write_enabled_marker('prod', sys.argv[2])",
			"first = json.load(open(sys.argv[2] + '/enabled.json'))",
			'time.sleep(1.1)',
			"mod.write_enabled_marker('prod', sys.argv[2])",
			"second = json.load(open(sys.argv[2] + '/enabled.json'))",
			"rendered = mod.render('ExecStart=__PREFIX__/bin/x __DEPLOYMENT__', 'staging', '/opt/beecodeai/backup-staging')",
			"print(json.dumps({'first': first['enabledAt'], 'second': second['enabledAt'], 'enabled': second['enabled'], 'rendered': rendered}))",
		],
		[join(root, 'install.py'), dir],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.equal(out.first, out.second)
	assert.equal(out.enabled, true)
	assert.equal(out.rendered, 'ExecStart=/opt/beecodeai/backup-staging/bin/x staging')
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
	const cfg = join(dir, 'backup.env')
	writeFileSync(cfg, 'BEECODEAI_BACKUP_DEPLOYMENT=prod\nBEECODEAI_BACKUP_STATUS_DIR=' + statusDir + '\n')
	const r = runEntry(['backup', '--bogus'], { env: { ...process.env, BEECODEAI_BACKUP_ENV_FILE: cfg } })
	assert.equal(r.status, 1, r.stderr)
	const rec = finishedRecord(statusDir)
	assert.equal(rec.kind, 'backup')
	assert.equal(rec.result, 'failure')
	assert.equal(rec.errorCode, 'config')
	assert.ok(rec.errorMessage.length > 0)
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
		const rec = finishedRecord(statusDir)
		assert.equal(rec.kind, command === 'check' ? 'check' : 'drill')
		assert.equal(rec.result, 'failure')
		assert.equal(rec.errorCode, 'config')
		assert.ok(rec.errorMessage.length > 0)
		if (command === 'restore-drill') assert.equal(rec.recoveryDurationMs, 0)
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

test('table-count query failure maps to unknown', () => {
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

test('unwritable status dir is fail-loud, not silent', () => {
	const dir = tempDir('bcai-status-fail-')
	const r = runPython(
		[
			'import sys, json',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core',
			"bad = core.Config('/nonexistent', {'BEECODEAI_BACKUP_DEPLOYMENT': 'prod', 'BEECODEAI_BACKUP_STATUS_DIR': '/etc/hostname/bcai-nope'})",
			"badrun = core.Run('backup', bad)",
			'badrun.start_status()',
			'badrun.finalize()',
			"good = core.Config('/nonexistent', {'BEECODEAI_BACKUP_DEPLOYMENT': 'prod', 'BEECODEAI_BACKUP_STATUS_DIR': sys.argv[2]})",
			"goodrun = core.Run('backup', good)",
			'goodrun.start_status()',
			"goodrun.result = 'success'; goodrun.error_code = ''",
			'goodrun.finalize()',
			"print(json.dumps({'bad': badrun.status_failed, 'badPath': str(badrun.status.path), 'good': goodrun.status_failed, 'goodPath': str(goodrun.status.path)}))",
		],
		[bin, dir],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.equal(out.bad, true)
	assert.equal(out.badPath, 'None')
	assert.equal(out.good, false)
	assert.match(out.goodPath, /\.jsonl$/)
	assert.match(r.stderr, /cannot create status file/)
})

test('root entry points do not write __pycache__ into the source tree (task 44049)', () => {
	const dir = tempDir('bcai-pycache-')
	const copied = join(dir, 'backup')
	// 跳过源码树里已有的 __pycache__：那可能是本地验证（如 py_compile）留下的，
	// 复制进来会被下面的断言误报成「入口点写了缓存」。只测入口点本次是否写出。
	cpSync(root, copied, {
		recursive: true,
		filter: (src) => basename(src) !== '__pycache__',
	})
	// 不带 -B 运行；修复前 root 运行会在源码树写出 root 属主的 __pycache__。
	const backup = spawnSync(python, [join(copied, 'bin', 'beecodeai-backup'), 'check', '--bogus'], {
		encoding: 'utf8',
	})
	assert.equal(backup.status, 2, backup.stderr)
	const install = spawnSync(python, [join(copied, 'install.py'), '--help'], { encoding: 'utf8' })
	assert.equal(install.status, 0, install.stderr)
	const caches = []
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name)
			if (!statSync(full).isDirectory()) continue
			if (name === '__pycache__') caches.push(full)
			else walk(full)
		}
	}
	walk(copied)
	assert.deepEqual(caches, [])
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
			'for name, args in (("enable_timers", ("prod",)), ("daemon_reload", ())):',
			'    try:',
			'        getattr(mod, name)(*args)',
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

test('gitea container comes from the explicit override or package Gitea endpoint', () => {
	const dir = tempDir('bcai-gitea-select-')
	const giteaEnv = join(dir, 'deploy.env')
	writeFileSync(giteaEnv, 'DEPLOYMENT=prod\n')
	mkdirSync(join(dir, 'components', 'gitea'), { recursive: true })
	writeFileSync(join(dir, 'components', 'gitea', 'gitea.output.env'), 'GITEA_URL=http://gitea\n')
	const plainDir = tempDir('bcai-gitea-plain-')
	const plainEnv = join(plainDir, 'deploy.env')
	writeFileSync(plainEnv, 'DEPLOYMENT=prod\n')
	const r = runPython(
		[
			'import sys, json',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core, gitea',
			"derived = core.Config('/nonexistent', {'BEECODEAI_BACKUP_DEPLOY_ENV': sys.argv[2]})",
			"explicit = core.Config('/nonexistent', {'BEECODEAI_BACKUP_DEPLOY_ENV': sys.argv[2], 'BEECODEAI_BACKUP_GITEA_CONTAINER': 'custom-gitea'})",
			"plain = core.Config('/nonexistent', {'BEECODEAI_BACKUP_DEPLOY_ENV': sys.argv[3]})",
			"print(json.dumps({",
			"    'derived': gitea.select_container(derived, 'prod'),",
			"    'explicit': gitea.select_container(explicit, 'prod'),",
			"    'skipped': gitea.select_container(plain, 'prod'),",
			'}))',
		],
		[bin, giteaEnv, plainEnv],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.equal(out.derived, 'beecodeai-gitea-prod')
	assert.equal(out.explicit, 'custom-gitea')
	assert.equal(out.skipped, '')
})

test('gitea app.ini parsing reads only the database section and rejects SQLite', () => {
	const dir = tempDir('bcai-gitea-ini-')
	const appIni = join(dir, 'app.ini')
	writeFileSync(
		appIni,
		[
			'[server]',
			'NAME = not-the-database',
			'[database]',
			'DB_TYPE = postgres',
			'HOST = postgres:5432',
			'NAME = gitea',
			'USER = gitea',
			'PASSWD = db-secret',
			'',
		].join('\n'),
	)
	const sqliteIni = join(dir, 'sqlite.ini')
	writeFileSync(sqliteIni, '[database]\nDB_TYPE = sqlite3\nNAME = gitea\nUSER = gitea\n')
	const r = runPython(
		[
			'import sys, json',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core, gitea',
			'db = gitea.read_database(sys.argv[2])',
			"print(json.dumps({'name': db.name, 'user': db.user, 'password': db.password}))",
			'try:',
			'    gitea.read_database(sys.argv[3])',
			"    print('no-raise')",
			'except core.EngineError as exc:',
			"    print('code=' + exc.code)",
		],
		[bin, appIni, sqliteIni],
	)
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /"name": "gitea"/)
	assert.match(r.stdout, /"password": "db-secret"/)
	assert.match(r.stdout, /code=config/)
})

test('gitea recovery marker round-trips and bare repositories are counted', () => {
	const dir = tempDir('bcai-gitea-marker-')
	const statusDir = join(dir, 'status')
	const repos = join(dir, 'repositories')
	mkdirSync(join(repos, 'alice', 'demo.git'), { recursive: true })
	mkdirSync(join(repos, 'alice', 'other.git'), { recursive: true })
	mkdirSync(join(repos, 'bob', 'working-tree'), { recursive: true })
	writeFileSync(join(repos, 'alice', 'demo.git', 'HEAD'), 'ref: refs/heads/main\n')
	const r = runPython(
		[
			'import sys, json',
			'sys.path.insert(0, sys.argv[1])',
			'from engine import core, gitea',
			"cfg = core.Config('/nonexistent', {'BEECODEAI_BACKUP_STATUS_DIR': sys.argv[2], 'BEECODEAI_BACKUP_DEPLOYMENT': 'prod'})",
			"marker = gitea.marker_path(cfg, 'prod')",
			"gitea.write_marker(marker, 'beecodeai-gitea-prod')",
			'import os, stat',
			'mode = stat.S_IMODE(os.stat(marker).st_mode)',
			'before = gitea.read_marker(marker)',
			'gitea.clear_marker(marker)',
			'after = gitea.read_marker(marker)',
			"print(json.dumps({'path': marker, 'mode': mode, 'container': before['container'], 'after': after, 'repos': gitea.count_bare_repos(sys.argv[3])}))",
		],
		[bin, statusDir, repos],
	)
	assert.equal(r.status, 0, r.stderr)
	const out = JSON.parse(r.stdout.trim())
	assert.match(out.path, /status\/state\/gitea-stopped$/)
	assert.equal(out.container, 'beecodeai-gitea-prod')
	assert.equal(out.after, null)
	assert.equal(out.repos, 2)
	assert.equal(out.mode, 0o600)
})

test('audit verifies deploy.env and Gitea against the manifest', () => {
	const dir = tempDir('bcai-gitea-audit-')
	const stage = join(dir, 'stage')
	const repos = join(stage, 'gitea', 'git', 'repositories')
	const etc = join(stage, 'gitea-etc')
	mkdirSync(join(repos, 'alice', 'demo.git'), { recursive: true })
	mkdirSync(join(etc, 'jwt'), { recursive: true })
	writeFileSync(join(stage, 'deploy.env'), 'SECRET_KEY=x\n')
	writeFileSync(join(stage, 'gitea-db.dump'), 'dump-bytes')
	writeFileSync(join(repos, 'alice', 'demo.git', 'HEAD'), 'ref: refs/heads/main\n')
	writeFileSync(join(etc, 'app.ini'), '[database]\nDB_TYPE = postgres\n')
	writeFileSync(join(etc, 'jwt', 'private.pem'), 'pem-bytes')
	const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
	const bytes = (path) =>
		Number(
			spawnSync('bash', ['-c', 'du -sb ' + JSON.stringify(path) + " | awk '{print $1}'"], {
				encoding: 'utf8',
			}).stdout.trim(),
		)
	const manifest = join(stage, 'MANIFEST.json')
	writeFileSync(
		manifest,
		JSON.stringify({
			schema: 1,
			attachments: { files: 0, bytes: 0 },
			deployEnv: {
				file: 'deploy.env',
				bytes: statSync(join(stage, 'deploy.env')).size,
				sha256: sha(join(stage, 'deploy.env')),
			},
			gitea: {
				present: true,
				container: 'beecodeai-gitea-prod',
				wasRunning: true,
				repos: {
					files: 1,
					bytes: bytes(repos),
					count: 1,
				},
				db: {
					file: 'gitea-db.dump',
					bytes: statSync(join(stage, 'gitea-db.dump')).size,
					sha256: sha(join(stage, 'gitea-db.dump')),
					sourceVersion: '17.11',
					drillTargetVersion: '17.11',
				},
				etc: {
					files: 2,
					bytes: bytes(etc),
					filesSha256: {
						'app.ini': sha(join(etc, 'app.ini')),
						'jwt/private.pem': sha(join(etc, 'jwt', 'private.pem')),
					},
				},
			},
		}),
	)
	const ok = runEntry(['audit', '--manifest', manifest])
	assert.equal(ok.status, 0, ok.stderr)
	assert.match(ok.stdout, /deploy\.env matches manifest/)
	assert.match(ok.stdout, /gitea repositories: files=1/)
	assert.match(ok.stdout, /gitea instance files match manifest \(2 files\)/)
	assert.match(ok.stdout, /AUDIT OK/)

	writeFileSync(join(etc, 'app.ini'), 'tampered')
	const bad = runEntry(['audit', '--manifest', manifest])
	assert.notEqual(bad.status, 0)
	assert.match(bad.stderr, /gitea instance file sha256 differs: app\.ini/)
})

test('audit skips Gitea when the manifest says it was not present', () => {
	const dir = tempDir('bcai-gitea-absent-')
	const manifest = join(dir, 'MANIFEST.json')
	writeFileSync(
		manifest,
		JSON.stringify({ schema: 1, attachments: { files: 0, bytes: 0 }, gitea: { present: false } }),
	)
	const r = runEntry(['audit', '--manifest', manifest])
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /AUDIT OK/)
})

test('installer copies and enables the Gitea resume oneshot', () => {
	const dir = tempDir('bcai-gitea-unit-')
	const fakebin = join(dir, 'fakebin')
	mkdirSync(fakebin, { recursive: true })
	const log = join(dir, 'systemctl.log')
	writeFileSync(
		join(fakebin, 'systemctl'),
		'#!/bin/bash\nprintf \'%s\\n\' "$*" >> "$SYSTEMCTL_LOG"\nexit 0\n',
		{ mode: 0o755 },
	)
	const r = runPython(
		[
			'import importlib.util, sys',
			'spec = importlib.util.spec_from_file_location("installer", sys.argv[1])',
			'mod = importlib.util.module_from_spec(spec)',
			'spec.loader.exec_module(mod)',
			"print(','.join(mod.deployment_units('prod')))",
			"mod.enable_units('prod')",
			"mod.disable_units('prod')",
		],
		[join(root, 'install.py')],
		{ env: { ...process.env, PATH: fakebin + ':' + process.env.PATH, SYSTEMCTL_LOG: log } },
	)
	assert.equal(r.status, 0, r.stderr)
	assert.match(r.stdout, /beecodeai-backup-gitea-resume-prod\.service/)
	const calls = readFileSync(log, 'utf8')
	assert.match(calls, /enable beecodeai-backup-gitea-resume-prod\.service/)
	assert.match(calls, /disable --now beecodeai-backup-gitea-resume-prod\.service/)
})

test('backup component keeps one restic repo and no secret scan', () => {
	const sources = {
		core: readFileSync(join(bin, 'engine', 'core.py'), 'utf8'),
		backup: readFileSync(join(bin, 'engine', 'backup.py'), 'utf8'),
		check: readFileSync(join(bin, 'engine', 'check.py'), 'utf8'),
		restore: readFileSync(join(bin, 'engine', 'restore.py'), 'utf8'),
		install: readFileSync(join(root, 'install.py'), 'utf8'),
	}
	for (const [name, text] of Object.entries(sources)) {
		assert.doesNotMatch(text, /KEY_REPOSITORY|KEY_PASSWORD|key_password/, name + ' still uses the key repo')
	}
	assert.doesNotMatch(sources.core, /SECRET_SCAN_KEYS|scan_dir_for_secret|file_contains_secret/)
	assert.doesNotMatch(sources.backup, /scan_secrets|secret_scan_failed/)
	assert.doesNotMatch(sources.restore, /--key-snapshot/)
	// The manifest always carries a gitea section (present=false when not configured).
	assert.match(sources.backup, /gitea_section = \{"present": False\}/)
	assert.match(sources.backup, /"gitea": gitea_section/)
	assert.match(sources.backup, /stage_deploy_env\(cfg, stage\)/)
})

test('restore reads the snapshot deploy.env, never the live host file', () => {
	const dir = tempDir('bcai-restore-env-')
	const tree = join(dir, 'backup-tree')
	const source = join(dir, 'source')
	const stage = join(source, 'var', 'lib', 'beecodeai-backup', 'stage', 'prod')
	mkdirSync(join(stage, 'attachments'), { recursive: true })
	writeFileSync(join(stage, 'db.dump'), 'snapshot-dump')
	writeFileSync(
		join(stage, 'deploy.env'),
		'SERVER_BUILD_ID=from-snapshot\nSECRET_KEY=snapshot-secret\nDB_PASSWORD=snapshot-db\n',
	)
	writeFileSync(join(stage, 'attachments', 'a.bin'), 'x')
	const liveEnv = join(dir, 'live-deploy.env')
	writeFileSync(
		liveEnv,
		'SERVER_BUILD_ID=from-live-host\nSECRET_KEY=live-secret\nDB_PASSWORD=live-db\n',
	)
	const fakebin = join(dir, 'fakebin')
	mkdirSync(fakebin, { recursive: true })
	writeFileSync(
		join(fakebin, 'restic'),
		[
			'#!/bin/bash',
			'set -e',
			'target=""',
			'while [ $# -gt 0 ]; do',
			'  if [ "$1" = "--target" ]; then target="$2"; shift 2; else shift; fi',
			'done',
			'[ -n "$target" ] || exit 2',
			'mkdir -p "$target"',
			'cp -a "$FAKE_RESTORE_SOURCE/." "$target/"',
			'',
		].join('\n'),
		{ mode: 0o755 },
	)
	writeFileSync(
		join(fakebin, 'docker'),
		[
			'#!/bin/bash',
			'printf \'%s\\n\' "$*" >> "$DOCKER_LOG"',
			'case " $* " in *" pg_restore "*) cat >/dev/null ;; esac',
			'exit 0',
			'',
		].join('\n'),
		{ mode: 0o755 },
	)
	const restoreScript = [
		'import sys, json',
		'sys.path.insert(0, sys.argv[1])',
		'from engine import core, restore',
		"restore.BACKUP_TREE = sys.argv[2].rstrip('/') + '/'",
		'cfg = core.Config("/nonexistent", {',
		'    "BEECODEAI_BACKUP_STAGE_DIR": "/var/lib/beecodeai-backup/stage/prod",',
		'    "BEECODEAI_BACKUP_DEPLOY_ENV": sys.argv[3],',
		'    "BEECODEAI_BACKUP_RESTIC_REPOSITORY": "/repo",',
		'    "BEECODEAI_BACKUP_RESTIC_PASSWORD_FILE": "/pass",',
		'})',
		"state = restore.restore_data(cfg, 'drill', sys.argv[4], 'latest', force=True)",
		"print(json.dumps({'envPath': state.env_path, 'build': state.server_build_id, 'secret': state.env.get('SECRET_KEY'), 'db': state.env.get('DB_PASSWORD')}))",
	]
	const runRestore = (dataDir, envFile) =>
		runPython(restoreScript, [bin, tree, envFile, dataDir], {
			env: {
				...process.env,
				PATH: fakebin + ':' + process.env.PATH,
				FAKE_RESTORE_SOURCE: source,
				DOCKER_LOG: join(dir, 'docker.log'),
			},
		})

	const firstDir = join(tree, 'restore-live-exists')
	const first = runRestore(firstDir, liveEnv)
	assert.equal(first.status, 0, first.stderr)
	const firstOut = JSON.parse(first.stdout.trim())
	assert.equal(
		firstOut.envPath,
		join(firstDir, 'data', 'var', 'lib', 'beecodeai-backup', 'stage', 'prod', 'deploy.env'),
	)
	assert.equal(firstOut.build, 'from-snapshot')
	assert.equal(firstOut.secret, 'snapshot-secret')
	assert.equal(firstOut.db, 'snapshot-db')

	// New machine: the live deploy.env does not exist at all.
	const secondDir = join(tree, 'restore-no-live-env')
	const second = runRestore(secondDir, join(dir, 'missing', 'deploy.env'))
	assert.equal(second.status, 0, second.stderr)
	const secondOut = JSON.parse(second.stdout.trim())
	assert.equal(secondOut.build, 'from-snapshot')
	assert.equal(secondOut.secret, 'snapshot-secret')
})

test('resume-gitea leaves the marker alone while another backup holds the lock', async () => {
	const dir = tempDir('bcai-resume-lock-')
	const statusDir = join(dir, 'status')
	mkdirSync(join(statusDir, 'state'), { recursive: true })
	const marker = join(statusDir, 'state', 'gitea-stopped')
	writeFileSync(marker, JSON.stringify({ container: 'fake-gitea' }) + '\n')
	chmodSync(marker, 0o600)
	const lock = join(dir, 'backup.lock')
	writeFileSync(lock, '')
	const cfg = join(dir, 'backup.env')
	writeFileSync(
		cfg,
		[
			'BEECODEAI_BACKUP_DEPLOYMENT=prod',
			'BEECODEAI_BACKUP_STATUS_DIR=' + statusDir,
			'BEECODEAI_BACKUP_LOCK_FILE=' + lock,
			'',
		].join('\n'),
	)
	const fakebin = join(dir, 'fakebin')
	mkdirSync(fakebin, { recursive: true })
	const dockerLog = join(dir, 'docker.log')
	writeFileSync(
		join(fakebin, 'docker'),
		[
			'#!/bin/bash',
			'printf \'%s\\n\' "$*" >> "$DOCKER_LOG"',
			'exit 1',
			'',
		].join('\n'),
		{ mode: 0o755 },
	)

	const holder = spawn('bash', ['-c', 'flock "$1" -c "echo ready; sleep 5"', '--', lock])
	await new Promise((resolve, reject) => {
		holder.once('error', reject)
		holder.stdout.once('data', resolve)
	})
	try {
		const r = runEntry(['resume-gitea'], {
			env: {
				...process.env,
				BEECODEAI_BACKUP_ENV_FILE: cfg,
				PATH: fakebin + ':' + process.env.PATH,
				DOCKER_LOG: dockerLog,
			},
		})
		assert.equal(r.status, 0, r.stderr)
		assert.match(r.stderr, /another backup job is running/)
		assert.equal(existsSync(dockerLog), false, 'resume-gitea must not touch docker')
		assert.equal(existsSync(marker), true, 'marker must survive while the lock is held')
	} finally {
		holder.kill('SIGTERM')
	}
})
