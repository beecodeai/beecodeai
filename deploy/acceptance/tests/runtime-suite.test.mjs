import assert from 'node:assert/strict'
import test from 'node:test'
import { selectScenarioNames } from '../verifier/runtime-suite.mjs'

test('selects the four quick cases and adds both crash cases only for full', () => {
  assert.deepEqual(selectScenarioNames('quick'), [
    'kickoff',
    'follow-up-and-tool',
    'interrupt-and-continue',
    'close-and-resume',
  ])
  assert.deepEqual(selectScenarioNames('full'), [
    'kickoff',
    'follow-up-and-tool',
    'interrupt-and-continue',
    'close-and-resume',
    'worker-crash-recovery',
    'daemon-crash-and-resume',
  ])
  assert.throws(() => selectScenarioNames('unknown'), /profile/)
})
