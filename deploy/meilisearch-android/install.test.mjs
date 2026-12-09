import assert from 'node:assert/strict'
import test from 'node:test'
import {
	parseArgs,
	readPinnedVersion,
} from './install.mjs'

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
