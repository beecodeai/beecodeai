import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readLock } from '../android-runtime/build.mjs'
import { diffAssets, groupByDir } from './check-cloud-assets.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')

test('清单是唯一真源：每个条目都带 path / size / sha256，prebuilt 也在清单里', () => {
	const lock = readLock(REPO_ROOT)
	assert.ok(lock.files.length > 150)
	for (const entry of lock.files) {
		assert.equal(typeof entry.path, 'string')
		assert.ok(Number.isSafeInteger(entry.size))
		assert.match(entry.sha256, /^[0-9a-f]{64}$/)
	}
	assert.ok(lock.files.some((entry) => entry.path.startsWith('bootstrap/')))
	assert.ok(lock.files.some((entry) => entry.path.startsWith('libbun/')))
	assert.equal(lock.files.filter((entry) => entry.path.startsWith('prebuilt/')).length, 2)
})

test('groupByDir 按目录分组：版本目录也各自一组', () => {
	const groups = groupByDir([
		{ path: 'debs/a.deb' },
		{ path: 'debs/b.deb' },
		{ path: 'libbun/1.4.5/1a85377dfcd0/libbun.so.zst' },
	])
	assert.deepEqual([...groups.keys()], ['debs', 'libbun/1.4.5/1a85377dfcd0'])
	assert.equal(groups.get('debs').length, 2)
})

test('diffAssets：一致返回空；缺件、大小不符、sha256 不符分别报出', () => {
	const files = [
		{ path: 'debs/a.deb', size: 4, sha256: hash('deb!') },
		{ path: 'sysroot/b.deb', size: 8, sha256: hash('sysroot!') },
	]
	const remote = new Map([
		['debs/a.deb', { size: 4, sha256: hash('deb!') }],
		['sysroot/b.deb', { size: 8, sha256: hash('sysroot!') }],
	])
	assert.deepEqual(diffAssets(files, remote), [])

	assert.match(diffAssets([{ path: 'pi/x.tar.zst', size: 1, sha256: hash('x') }], remote)[0], /云盘缺少此文件/)

	const wrongSize = new Map(remote)
	wrongSize.set('debs/a.deb', { size: 5, sha256: hash('deb!') })
	assert.match(diffAssets(files, wrongSize)[0], /大小 5，清单里是 4/)

	const wrongSha = new Map(remote)
	wrongSha.set('sysroot/b.deb', { size: 8, sha256: hash('other') })
	assert.match(diffAssets(files, wrongSha)[0], /sha256 不符/)

	// 服务端没给 content_hash：按"无法确认"报，而不是当成一致。
	const noHash = new Map(remote)
	noHash.set('debs/a.deb', { size: 4, sha256: null })
	assert.match(diffAssets(files, noHash)[0], /无法确认内容/)

	// 云盘多出来的文件不报：清单只要求"这些文件在"。
	const extra = new Map(remote)
	extra.set('debs/old.deb', { size: 3, sha256: hash('old') })
	assert.deepEqual(diffAssets(files, extra), [])
})

test('diffAssets 不受真实云盘影响：纯函数只看传入的清单与列目录结果', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cloud-assets-test-'))
	try {
		mkdirSync(join(dir, 'debs'), { recursive: true })
		writeFileSync(join(dir, 'debs/a.deb'), 'deb!')
		assert.equal(diffAssets([{ path: 'debs/a.deb', size: 4, sha256: hash('deb!') }], new Map([
			['debs/a.deb', { size: 4, sha256: hash('deb!') }],
		])).length, 0)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

function hash(text) {
	return createHash('sha256').update(text).digest('hex')
}
