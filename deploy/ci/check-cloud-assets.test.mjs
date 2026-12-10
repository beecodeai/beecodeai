import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readLock } from '../android-runtime/build.mjs'
import { diffAssets, expectedAssets } from './check-cloud-assets.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')

function writeAsset(root, path, content) {
	const file = join(root, path)
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, content)
	return {
		path,
		size: Buffer.byteLength(content),
		sha256: createHash('sha256').update(content).digest('hex'),
	}
}

test('expectedAssets 覆盖锁里的全部云盘条目，跳过本机构建的 prebuilt', () => {
	const lock = readLock(REPO_ROOT)
	const assets = expectedAssets(lock)
	const expectedCount =
		lock.termux.packages.length +
		lock.sysroot.packages.length +
		1 + // pi
		1 + // ccusage
		1 + // tzdata
		1 + // meilisearch
		lock.libbun.artifacts.length + // libbun：运行时、launcher、ART 宿主
		lock.vision.models.length +
		2 // bootstrap：官方 ZIP + 压缩产物
	assert.equal(assets.length, expectedCount)
	assert.ok(
		assets.some(
			(asset) => asset.path === 'meilisearch/' + lock.meilisearch.version + '/' + lock.meilisearch.artifact,
		),
	)
	assert.ok(
		assets.some(
			(asset) =>
				asset.path === 'libbun/' + lock.libbun.version + '/' + lock.libbun.buildId + '/' + lock.libbun.artifacts[0].file,
		),
	)
	// 锁字段拼错时路径会带 undefined，夜间比对就变成「云盘缺少此文件」。
	assert.ok(assets.every((asset) => !asset.path.includes('undefined')))
	assert.ok(assets.some((asset) => asset.path.startsWith('bootstrap/')))
	assert.ok(!assets.some((asset) => asset.path.startsWith('prebuilt/')))
})

test('diffAssets：一致返回空；缺件、大小不符、sha256 不符分别报出', () => {
	const root = mkdtempSync(join(tmpdir(), 'cloud-assets-test-'))
	try {
		const deb = writeAsset(root, 'debs/a.deb', 'deb-content')
		const sysroot = writeAsset(root, 'sysroot/b.deb', 'sysroot-content')
		assert.deepEqual(diffAssets([deb, sysroot], root), [])

		const missing = { path: 'pi/x.tar.zst', size: 1, sha256: 'x' }
		assert.match(diffAssets([missing], root)[0], /云盘缺少此文件/)

		const wrongSize = { ...deb, size: deb.size + 1 }
		assert.match(diffAssets([wrongSize], root)[0], /大小/)

		const wrongSha = { ...sysroot, sha256: '0'.repeat(64) }
		assert.match(diffAssets([wrongSha], root)[0], /sha256/)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
