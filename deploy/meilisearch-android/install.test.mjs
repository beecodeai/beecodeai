import assert from 'node:assert/strict'
import test from 'node:test'
import {
	ARTIFACT_IN_RUNTIME,
	ensureManifestEntries,
	LICENSE_IN_RUNTIME,
	manifestLine,
	parseArgs,
	readPinnedVersion,
} from './install.mjs'

test('manifestLine 用 \t 分隔路径与可执行位', () => {
	assert.equal(manifestLine({ path: ARTIFACT_IN_RUNTIME, executable: false }), 'usr/lib/libmeilisearch.so\t0')
	assert.equal(
		manifestLine({ path: LICENSE_IN_RUNTIME, executable: false }),
		'usr/share/licenses/meilisearch/LICENSE.md\t0',
	)
})

test('ensureManifestEntries 追加缺失条目且保持已有内容', () => {
	const before = 'usr/bin/node\t1\nusr/bin/bun\t1\n'
	const { text, added } = ensureManifestEntries(before)
	assert.equal(added.length, 2)
	assert.ok(text.startsWith('usr/bin/node\t1\nusr/bin/bun\t1\n'))
	assert.ok(text.endsWith('usr/share/licenses/meilisearch/LICENSE.md\t0\n'))
	assert.ok(text.includes('usr/lib/libmeilisearch.so\t0\n'))
})

test('ensureManifestEntries 幂等：已登记不重复追加', () => {
	const once = ensureManifestEntries('usr/bin/node\t1\n').text
	const twice = ensureManifestEntries(once)
	assert.deepEqual(twice.added, [])
	assert.equal(twice.text, once)
})

test('ensureManifestEntries 处理空 manifest 与缺少结尾换行', () => {
	assert.equal(
		ensureManifestEntries('').text,
		'usr/lib/libmeilisearch.so\t0\nusr/share/licenses/meilisearch/LICENSE.md\t0\n',
	)
	const noNewline = ensureManifestEntries('usr/bin/node\t1')
	assert.ok(noNewline.text.startsWith('usr/bin/node\t1\n'))
})

test('parseArgs 要求 --runtime，接受 --artifact', () => {
	assert.throws(() => parseArgs([]), /--runtime/)
	const parsed = parseArgs(['--runtime', 'some/runtime', '--artifact', 'some/bin'])
	assert.match(parsed.runtime, /some\/runtime$/)
	assert.match(parsed.artifact, /some\/bin$/)
	assert.throws(() => parseArgs(['--nope']), /未知参数/)
})

test('readPinnedVersion 只接受 vX.Y.Z', () => {
	assert.equal(readPinnedVersion('v1.56.1\n'), 'v1.56.1')
	assert.throws(() => readPinnedVersion('1.56.1'), /版本非法/)
})
