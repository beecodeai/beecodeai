import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
	ensureManifestEntries,
	MANIFEST_ENTRIES,
	MANIFEST_LINKS,
	manifestLine,
	manifestLinkLine,
	parseArgs,
	readManifest,
} from './install.mjs'

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

/** 造一份合法的分发目录：MANIFEST.json + 三个文件。 */
function makeArtifactDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'libbun-install-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const files = {
		'libbun.so.zst': 'libbun-zst',
		bun: 'bun-launcher',
		'libbunhost.so': 'libbun-host',
	}
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(dir, name), content)
	}
	writeFileSync(
		join(dir, 'MANIFEST.json'),
		JSON.stringify({
			version: '1.4.5',
			target: 'aarch64-linux-android28',
			buildId: 'aaaaaaaaaaaa',
			canary: false,
			files: Object.entries(files).map(([file, content]) => ({
				file,
				size: Buffer.byteLength(content),
				sha256: sha256(content),
			})),
		}),
	)
	return dir
}

test('manifest 行：文件用 \t 分隔可执行位，链接用 LINK: 前缀', () => {
	assert.equal(manifestLine({ path: 'usr/bin/bun', executable: true }), 'usr/bin/bun\t1')
	assert.equal(manifestLine({ path: 'usr/lib/libbun.so', executable: false }), 'usr/lib/libbun.so\t0')
	assert.equal(manifestLinkLine({ path: 'usr/bin/bunx', target: 'bun' }), 'LINK:usr/bin/bunx\tbun')
})

test('ensureManifestEntries 一次补三件 + bunx 链接，且幂等', () => {
	const before = 'usr/bin/node\t1\n'
	const once = ensureManifestEntries(before)
	assert.equal(once.added.length, MANIFEST_ENTRIES.length + MANIFEST_LINKS.length)
	assert.ok(once.text.startsWith('usr/bin/node\t1\n'))
	assert.ok(once.text.includes('usr/bin/bun\t1\n'))
	assert.ok(once.text.includes('usr/lib/libbun.so\t0\n'))
	assert.ok(once.text.includes('LINK:usr/bin/bunx\tbun\n'))

	const twice = ensureManifestEntries(once.text)
	assert.deepEqual(twice.added, [])
	assert.equal(twice.text, once.text)
})

test('readManifest 只接受 canary=false 且三件 sha256 与清单一致', (t) => {
	const dir = makeArtifactDir(t)
	const manifest = readManifest(dir)
	assert.equal(manifest.buildId, 'aaaaaaaaaaaa')
	assert.equal(manifest.files.length, 3)
})

test('readManifest 在 sha256 不符时失败（安装期不做静默降级）', (t) => {
	const dir = makeArtifactDir(t)
	// 同长度、不同内容：命中 sha256 分支，而不是先被大小检查拦住。
	writeFileSync(join(dir, 'bun'), 'bun-launchex')
	assert.throws(() => readManifest(dir), /bun sha256 不符/)
})

test('readManifest 拒绝 canary 构建', (t) => {
	const dir = makeArtifactDir(t)
	const path = join(dir, 'MANIFEST.json')
	const manifest = JSON.parse(JSON.stringify(readManifest(dir)))
	manifest.canary = true
	writeFileSync(path, JSON.stringify(manifest))
	assert.throws(() => readManifest(dir), /canary 应为 false/)
})

test('parseArgs 要求 --runtime 与 --artifact-dir', () => {
	assert.throws(() => parseArgs([]), /--runtime/)
	assert.throws(() => parseArgs(['--runtime', 'x']), /--artifact-dir/)
	const parsed = parseArgs(['--runtime', 'some/runtime', '--artifact-dir', 'some/libbun'])
	assert.match(parsed.runtime, /some\/runtime$/)
	assert.match(parsed.artifactDir, /some\/libbun$/)
	assert.throws(() => parseArgs(['--nope']), /未知参数/)
})

test('readManifest 在缺 MANIFEST.json 时给出可执行的下一步', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'libbun-install-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	mkdirSync(dir, { recursive: true })
	assert.throws(() => readManifest(dir), /找不到 .*MANIFEST\.json/)
})
