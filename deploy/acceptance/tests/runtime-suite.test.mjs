import assert from 'node:assert/strict'
import test from 'node:test'
import * as runtimeSuite from '../verifier/runtime-suite.mjs'

const { selectScenarioNames } = runtimeSuite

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

test('stores only the prompts used by one case', () => {
  assert.equal(typeof runtimeSuite.selectCasePrompts, 'function')
  const prompts = {
    kickoff: 'kickoff',
    followUpFirst: 'first',
    followUpSecond: 'second',
    interrupt: 'interrupt',
  }

  assert.deepEqual(runtimeSuite.selectCasePrompts('follow-up-and-tool', prompts), {
    followUpFirst: 'first',
    followUpSecond: 'second',
  })
})

test('finishes a case after its scenario and closes its active Session before evidence is frozen', async () => {
  assert.equal(typeof runtimeSuite.runScenarioCase, 'function')
  const operations = []
  const scenario = {
    name: 'kickoff',
    run: async () => {
      operations.push('scenario')
      return { sessionId: 8 }
    },
  }
  const nowValues = [2_000]

  const result = await runtimeSuite.runScenarioCase({
    scenario,
    context: {},
    prompts: { kickoff: 'prompt', followUpFirst: 'unused' },
    caseStarted: 1_000,
    now: () => nowValues.shift(),
    closeSessions: async () => operations.push('close'),
  })

  assert.deepEqual(operations, ['scenario', 'close'])
  assert.deepEqual(result.result, { name: 'kickoff', status: 'passed', durationMs: 1_000 })
  assert.deepEqual(result.evidence, {
    schemaVersion: 1,
    name: 'kickoff',
    status: 'passed',
    startedAt: new Date(1_000).toISOString(),
    endedAt: new Date(2_000).toISOString(),
    validationNumbers: [],
    prompts: { kickoff: 'prompt' },
    facts: { sessionId: 8 },
  })
})
