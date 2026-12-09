import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
	installArtifacts,
	parseArgs,
	readManifest,
} from './install.mjs'

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

/** 造一份合法的分发目录：MANIFEST.json + 三个文件（libbun.so 用真实 zstd 压缩）。 */
function makeArtifactDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'libbun-install-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const plain = join(dir, 'libbun.so.plain')
	writeFileSync(plain, 'libbun-shared')
	execFileSync('zstd', ['-q', '-19', plain, '-o', join(dir, 'libbun.so.zst')])
	rmSync(plain)
	writeFileSync(join(dir, 'bun'), 'bun-launcher')
	writeFileSync(join(dir, 'libbunhost.so'), 'libbun-host')
	const files = ['libbun.so.zst', 'bun', 'libbunhost.so'].map((file) => {
		const content = readFileSync(join(dir, file))
		return { file, size: content.length, sha256: sha256(content) }
	})
	writeFileSync(
		join(dir, 'MANIFEST.json'),
		JSON.stringify({
			version: '1.4.5',
			target: 'aarch64-linux-android28',
			buildId: 'aaaaaaaaaaaa',
			canary: false,
			files,
		}),
	)
	return dir
}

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

test('installArtifacts 落三件产物，并把 bunx 建成指向 bun 的软链', (t) => {
	const dir = makeArtifactDir(t)
	const runtime = join(dir, 'runtime')
	mkdirSync(runtime, { recursive: true })
	installArtifacts({ runtime, artifactDir: dir })

	assert.equal(readFileSync(join(runtime, 'usr/bin/bun'), 'utf8'), 'bun-launcher')
	assert.equal(statSync(join(runtime, 'usr/bin/bun')).mode & 0o777, 0o755)
	assert.equal(readFileSync(join(runtime, 'usr/lib/libbun.so'), 'utf8'), 'libbun-shared')
	assert.equal(statSync(join(runtime, 'usr/lib/libbun.so')).mode & 0o777, 0o644)
	assert.equal(readFileSync(join(runtime, 'usr/lib/libbunhost.so'), 'utf8'), 'libbun-host')
	const bunx = join(runtime, 'usr/bin/bunx')
	assert.ok(lstatSync(bunx).isSymbolicLink(), 'bunx 必须是软链')
	assert.equal(readlinkSync(bunx), 'bun')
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
