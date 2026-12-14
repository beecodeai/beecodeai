import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AcceptanceInvalidError,
  AcceptanceUnavailableError,
} from '../verifier/acceptance-errors.mjs'
import * as runtimeSuite from '../verifier/runtime-suite.mjs'

const { selectScenarioNames } = runtimeSuite

test('selects the four quick cases and adds the restart cases only for full', () => {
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
    'interrupt-during-tool',
    'worker-crash-recovery',
    'daemon-crash-and-resume',
    'daemon-crash-continuation',
    'daemon-graceful-continuation',
  ])
  assert.throws(() => selectScenarioNames('unknown'), /profile/)
})

test('selects window B only when the process channel is available', () => {
  const local = runtimeSuite.selectRunnableScenarios('full', { hasProcessChannel: true })
  assert.ok(local.selected.some(({ name }) => name === 'interrupt-during-tool'))
  assert.deepEqual(local.excludedScenarios, [])

  const formal = runtimeSuite.selectRunnableScenarios('full', { hasProcessChannel: false })
  assert.ok(!formal.selected.some(({ name }) => name === 'interrupt-during-tool'))
  assert.equal(formal.selected.length, local.selected.length - 1)
  assert.deepEqual(
    formal.excludedScenarios.map((entry) => entry.name),
    ['interrupt-during-tool'],
  )
  assert.match(formal.excludedScenarios[0].reason, /process channel unavailable/u)

  const quick = runtimeSuite.selectRunnableScenarios('quick', { hasProcessChannel: true })
  assert.ok(!quick.selected.some(({ name }) => name === 'interrupt-during-tool'))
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
  assert.deepEqual(result.result, {
    name: 'kickoff',
    status: 'passed',
    durationMs: 1_000,
    promptSubmitted: false,
    runtimeControlEntered: false,
  })
  assert.deepEqual(result.evidence, {
    schemaVersion: 2,
    name: 'kickoff',
    status: 'passed',
    promptSubmitted: false,
    runtimeControlEntered: false,
    startedAt: new Date(1_000).toISOString(),
    endedAt: new Date(2_000).toISOString(),
    validationNumbers: [],
    prompts: { kickoff: 'prompt' },
    facts: { sessionId: 8 },
  })
})

test('keeps ordinary startup failures after prompt submission as Runtime failed', async () => {
  const result = await runtimeSuite.runScenarioCase({
    scenario: {
      name: 'kickoff',
      run: async (context) => {
        context.executionState.promptSubmitted = true
        throw new Error('Runtime Session readiness deadline exceeded')
      },
    },
    context: {},
    prompts: { kickoff: 'prompt' },
    closeSessions: async () => undefined,
  })

  assert.equal(result.result.status, 'failed')
  assert.equal(result.result.promptSubmitted, true)
  assert.equal(result.result.runtimeControlEntered, false)
})

test('uses only closed acceptance errors for unavailable or invalid case results', async () => {
  for (const [error, status] of [
    [new AcceptanceUnavailableError('fault ownership unavailable'), 'unavailable'],
    [new AcceptanceInvalidError('registration generation invalid'), 'invalid'],
  ]) {
    const result = await runtimeSuite.runScenarioCase({
      scenario: {
        name: 'kickoff',
        run: async () => {
          throw error
        },
      },
      context: {},
      prompts: { kickoff: 'prompt' },
      closeSessions: async () => undefined,
    })
    assert.equal(result.result.status, status)
  }
})

test('keeps cleanup failure as Runtime failed after an acceptance classification', async () => {
  for (const scenarioError of [
    new AcceptanceUnavailableError('fault ownership unavailable'),
    new AcceptanceInvalidError('registration generation invalid'),
  ]) {
    const result = await runtimeSuite.runScenarioCase({
      scenario: {
        name: 'kickoff',
        run: async () => {
          throw scenarioError
        },
      },
      context: {},
      prompts: { kickoff: 'prompt' },
      closeSessions: async () => {
        throw new Error('worker cleanup deadline exceeded')
      },
    })
    assert.equal(result.result.status, 'failed')
    assert.match(result.result.error, new RegExp(scenarioError.message))
    assert.match(result.result.error, /Session cleanup failed: worker cleanup deadline exceeded/)
  }
})

test('orders mixed report states without counting infrastructure as Runtime failed', () => {
  assert.equal(runtimeSuite.aggregateStatus(['passed', 'failed']), 'failed')
  assert.equal(runtimeSuite.aggregateStatus(['failed', 'unavailable']), 'unavailable')
  assert.equal(runtimeSuite.aggregateStatus(['unavailable', 'invalid']), 'invalid')
})

test('writes a setup-only unavailable report without Runtime failed cases', async () => {
  const reportRoot = await mkdtemp(join(tmpdir(), 'runtime-suite-setup-'))
  try {
    const result = await runtimeSuite.runRuntimeSuite({
      client: {
        runtimeInfo: async () => {
          throw new AcceptanceUnavailableError('Runtime inventory unavailable')
        },
      },
      computerId: 7,
      fixtureRepoRoot: '/fixture',
      runtimeType: 'claude',
      providerConfig: { env: {} },
      profile: 'quick',
      verifierRevision: 'abc123',
      target: { mode: 'local-source', targetId: 'test' },
      reportRoot,
    })

    assert.equal(result.report.status, 'unavailable')
    assert.deepEqual(result.report.summary, {
      passed: 0,
      failed: 0,
      unavailable: 0,
      invalid: 0,
      total: 0,
    })
    assert.deepEqual(result.report.cases, [])
    assert.match(await readFile(result.paths.markdown, 'utf8'), /Setup: \*\*UNAVAILABLE\*\*/)
  } finally {
    await rm(reportRoot, { recursive: true, force: true })
  }
})

test('writes a generic setup error as failed', async () => {
  const reportRoot = await mkdtemp(join(tmpdir(), 'runtime-suite-setup-failed-'))
  try {
    const result = await runtimeSuite.runRuntimeSuite({
      client: {
        runtimeInfo: async () => {
          throw new Error('Provider API returned HTTP 500')
        },
      },
      computerId: 7,
      fixtureRepoRoot: '/fixture',
      runtimeType: 'claude',
      providerConfig: { env: {} },
      profile: 'quick',
      verifierRevision: 'abc123',
      target: { mode: 'local-source', targetId: 'test' },
      reportRoot,
    })

    assert.equal(result.report.status, 'failed')
    assert.equal(result.report.setup.status, 'failed')
    assert.match(result.report.setup.error, /Provider API returned HTTP 500/)
    assert.deepEqual(result.report.cases, [])
    assert.match(await readFile(result.paths.markdown, 'utf8'), /Setup: \*\*FAILED\*\*/)
  } finally {
    await rm(reportRoot, { recursive: true, force: true })
  }
})

test('prepares a DeepSeek Harness Agent with the selected Model API', async () => {
  const reportRoot = await mkdtemp(join(tmpdir(), 'runtime-suite-deepseekharness-'))
  const agentCreates = []
  const installs = []
  let runtimeReads = 0
  try {
    const result = await runtimeSuite.runRuntimeSuite({
      client: {
        runtimeInfo: async () => {
          runtimeReads += 1
          return {
            items: [
              runtimeReads === 1
                ? {
                    type: 'deepseekharness',
                    registered: true,
                    availability: 'unavailable',
                    installable: true,
                    installing: false,
                  }
                : { type: 'deepseekharness', registered: true, availability: 'available' },
            ],
          }
        },
        installRuntime: async (computerId, runtimeType) => {
          installs.push({ computerId, runtimeType })
          return { installing: true }
        },
        createProvider: async () => ({ id: 41 }),
        createAgent: async (body) => {
          agentCreates.push(body)
          return { id: 42 }
        },
        createRepo: async () => {
          throw new Error('stop after Agent preparation')
        },
      },
      computerId: 7,
      fixtureRepoRoot: '/fixture',
      runtimeType: 'deepseekharness',
      providerConfig: {
        apiKey: 'secret',
        anthropicUrl: 'https://anthropic.invalid',
        modelId: 'anthropic-model',
        modelApi: 'anthropic.messages',
        env: { ANTHROPIC_AUTH_TOKEN: 'secret' },
      },
      profile: 'quick',
      verifierRevision: 'abc123',
      target: { mode: 'local-source', targetId: 'test' },
      reportRoot,
    })

    assert.equal(result.report.setup.status, 'failed')
    assert.deepEqual(installs, [{ computerId: 7, runtimeType: 'deepseekharness' }])
    assert.equal(agentCreates.length, 1)
    const [{ name, ...agentConfig }] = agentCreates
    assert.equal(typeof name, 'string')
    assert.deepEqual(agentConfig, {
      computerId: 7,
      runtimeType: 'deepseekharness',
      providerId: 41,
      modelId: 'anthropic-model',
      modelApi: 'anthropic.messages',
    })
  } finally {
    await rm(reportRoot, { recursive: true, force: true })
  }
})

test('does not install a Runtime whose adapter is not registered', async () => {
  const reportRoot = await mkdtemp(join(tmpdir(), 'runtime-suite-unregistered-'))
  const installs = []
  try {
    const result = await runtimeSuite.runRuntimeSuite({
      client: {
        runtimeInfo: async () => ({
          items: [
            {
              type: 'deepseekharness',
              registered: false,
              availability: 'unavailable',
              installable: true,
              unavailableReason: 'Runtime adapter failed to register',
            },
          ],
        }),
        installRuntime: async (computerId, runtimeType) => {
          installs.push({ computerId, runtimeType })
        },
      },
      computerId: 7,
      fixtureRepoRoot: '/fixture',
      runtimeType: 'deepseekharness',
      providerConfig: { env: {} },
      profile: 'quick',
      verifierRevision: 'abc123',
      target: { mode: 'local-source', targetId: 'test' },
      reportRoot,
    })

    assert.equal(result.report.status, 'unavailable')
    assert.equal(result.report.setup.status, 'unavailable')
    assert.match(result.report.setup.error, /Runtime adapter failed to register/)
    assert.deepEqual(installs, [])
  } finally {
    await rm(reportRoot, { recursive: true, force: true })
  }
})

test('报告 target 带上 daemon 实际解析到的引擎版本', () => {
  const target = { mode: 'local-source', targetId: 'run-1000' }
  assert.deepEqual(runtimeSuite.reportTarget(target, { version: '0.3.0-rc.1' }), {
    mode: 'local-source',
    targetId: 'run-1000',
    runtimeVersion: '0.3.0-rc.1',
  })
  // 版本取不到时不写该字段：不能编一个版本出来
  assert.deepEqual(runtimeSuite.reportTarget(target, undefined), target)
  assert.deepEqual(runtimeSuite.reportTarget(target, {}), target)
})
