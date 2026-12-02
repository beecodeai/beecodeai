import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkApkRuntimeAssets } from '../../webapp/scripts/check-apk-runtime-assets.mjs'
import * as androidRuntime from './build.mjs'

test('packs only installable files; repair sources are independently decodable', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'bee-android-pack-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const assets = join(dir, 'assets')
	const runtime = join(assets, 'runtime')
	mkdirSync(join(runtime, 'bin'), { recursive: true })
	writeFileSync(join(assets, 'termux-bootstrap.zip'), 'bootstrap unchanged')
	writeFileSync(join(runtime, 'manifest.txt'), 'bin/node\t1\nlib.txt\t0\nLINK:bin/alias\tnode\n')
	writeFileSync(join(runtime, 'integrity.json'), JSON.stringify({ files: [{ path: 'bin/node' }] }))
	writeFileSync(join(runtime, 'bin/node'), 'critical binary')
	writeFileSync(join(runtime, 'lib.txt'), 'other content')
	writeFileSync(join(runtime, 'unused.txt'), 'not in install manifest')

	androidRuntime.packRuntimeAssets(runtime)

	assert.equal(readFileSync(join(assets, 'termux-bootstrap.zip'), 'utf8'), 'bootstrap unchanged')
	for (const file of ['bin/node', 'lib.txt', 'unused.txt']) assert.equal(existsSync(join(runtime, file)), false)
	const decoded = execFileSync('zstd', ['-dc', join(runtime, 'bin/node.zst')], { encoding: 'utf8' })
	assert.equal(decoded, 'critical binary')
	const zip = join(dir, 'extra.zip')
	execFileSync('zstd', ['-dq', '-o', zip, join(assets, 'runtime-extra.zip.zst')])
	assert.equal(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }), 'lib.txt\n')
	assert.equal(execFileSync('unzip', ['-p', zip, 'lib.txt'], { encoding: 'utf8' }), 'other content')

	const apk = join(dir, 'fixture.apk')
	execFileSync('zip', ['-qr0', apk, 'assets'], { cwd: dir })
	assert.deepEqual(checkApkRuntimeAssets(apk), { checked: 2, missing: [] })
	execFileSync('zip', ['-qd', apk, 'assets/runtime/bin/node.zst'])
	assert.deepEqual(checkApkRuntimeAssets(apk), { checked: 2, missing: ['bin/node'] })
})
