import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCliArguments } from '../cli/arguments.mjs'

test('parses the four canonical command forms', () => {
  assert.deepEqual(parseCliArguments(['environment', 'start']), {
    command: 'environment-start',
    options: {},
  })
  assert.deepEqual(parseCliArguments(['verify']), { command: 'verify', options: {} })
  assert.deepEqual(parseCliArguments(['run', '--local']), {
    command: 'run-local',
    options: {},
  })
  assert.deepEqual(parseCliArguments(['doctor']), { command: 'doctor', options: {} })
})

test('rejects obsolete and incomplete command forms', () => {
  assert.throws(() => parseCliArguments(['l3']), /Unknown command/)
  assert.throws(() => parseCliArguments(['environment']), /Usage:/)
  assert.throws(() => parseCliArguments(['run']), /requires --local/)
  assert.throws(() => parseCliArguments(['verify', '--local']), /Unknown option/)
})
