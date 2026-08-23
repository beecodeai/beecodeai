import { expect, it, vi } from 'vitest'
import type {
  AcceptanceCaseRecord,
  AcceptanceRunRecord,
  AcceptanceScenario,
} from '../../src/acceptance-contract.js'
import {
  RuntimeSuiteDriver,
  type RuntimeSuiteScenarioExecutor,
} from '../../src/runtime-suite-driver.js'

function run(profile: 'quick' | 'full' = 'quick'): AcceptanceRunRecord {
  return {
    id: 7,
    profile,
    rounds: profile === 'quick' ? 1 : 2,
    targets: [
      {
        computerId: 3,
        runtimeType: 'claude',
        model: { kind: 'builtin', modelId: 'sonnet' },
      },
    ],
    status: 'running',
    environment: { serverBuildId: null, computers: [] },
    ownedResources: { agentIds: [], tasks: [], sessionIds: [], workfileIds: [] },
    summary: { total: 0, passed: 0, failed: 0, formalEligible: false },
    cleanup: { failureCount: 0, lastFailure: null, confirmedAt: null },
    error: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: 1,
    cancelRequestedAt: null,
    cleanupStartedAt: null,
    completedAt: null,
    detailPrunedAt: null,
  }
}

function acceptanceCase(id: number, scenario: AcceptanceScenario): AcceptanceCaseRecord {
  return {
    id,
    runId: 7,
    scope: 'target',
    scenario,
    status: 'queued',
    targetIndex: 0,
    round: 1,
    computerId: null,
    representativeTargetIndex: null,
    prompt: `prompt-${scenario}`,
    evidence: null,
    error: null,
    taskId: null,
    sessionId: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    completedAt: null,
  }
}

it('runs all four quick scenarios with Runtime-neutral prompts and persists each result', async () => {
  const created: AcceptanceScenario[] = []
  const finished: Array<{ scenario: AcceptanceScenario; status: string }> = []
  let nextId = 1
  const cases = new Map<number, AcceptanceCaseRecord>()
  const repository = {
    createTargetCase: vi.fn(async (input: { scenario: AcceptanceScenario; prompt: string }) => {
      created.push(input.scenario)
      const value = { ...acceptanceCase(nextId++, input.scenario), prompt: input.prompt }
      cases.set(value.id, value)
      return value
    }),
    startCase: vi.fn(async (_runId: number, caseId: number) => ({
      ...cases.get(caseId)!,
      status: 'running' as const,
    })),
    finishCase: vi.fn(async (input: { caseId: number; status: 'passed' | 'failed' }) => {
      finished.push({ scenario: cases.get(input.caseId)!.scenario, status: input.status })
      return null
    }),
  }
  const executor: RuntimeSuiteScenarioExecutor = {
    run: vi.fn(async ({ acceptanceCase: value }) => ({ scenario: value.scenario })),
    cleanupRun: vi.fn(async () => undefined),
  }
  const driver = new RuntimeSuiteDriver(repository, executor, { nonce: () => 'nonce' })

  await driver.execute(run(), new AbortController().signal)

  expect(created).toEqual([
    'kickoff',
    'follow-up-and-tool',
    'interrupt-and-continue',
    'close-and-cleanup',
  ])
  expect(finished).toEqual(created.map((scenario) => ({ scenario, status: 'passed' })))
  expect(
    repository.createTargetCase.mock.calls.every(([input]) => !input.prompt.includes('Bash')),
  ).toBe(true)
})

it('records one case failure and continues with the remaining scenarios', async () => {
  let nextId = 1
  const cases = new Map<number, AcceptanceCaseRecord>()
  const finished: Array<{ caseId: number; status: string; error?: { code: string } }> = []
  const repository = {
    createTargetCase: vi.fn(async (input: { scenario: AcceptanceScenario }) => {
      const value = acceptanceCase(nextId++, input.scenario)
      cases.set(value.id, value)
      return value
    }),
    startCase: vi.fn(async (_runId: number, caseId: number) => ({
      ...cases.get(caseId)!,
      status: 'running' as const,
    })),
    finishCase: vi.fn(async (input: (typeof finished)[number]) => {
      finished.push(input)
      return null
    }),
  }
  const executor: RuntimeSuiteScenarioExecutor = {
    run: vi.fn(async ({ acceptanceCase: value }) => {
      if (value.scenario === 'follow-up-and-tool') throw new Error('workfile mismatch')
      return { scenario: value.scenario }
    }),
    cleanupRun: vi.fn(async () => undefined),
  }

  await new RuntimeSuiteDriver(repository, executor, { nonce: () => 'nonce' }).execute(
    run(),
    new AbortController().signal,
  )

  expect(executor.run).toHaveBeenCalledTimes(4)
  expect(finished.map(({ status }) => status)).toEqual(['passed', 'failed', 'passed', 'passed'])
  expect(finished[1]?.error).toMatchObject({ code: 'AcceptanceCaseFailed' })
})

it('delegates run-owned cleanup to the concrete scenario executor', async () => {
  const executor: RuntimeSuiteScenarioExecutor = {
    run: vi.fn(),
    cleanupRun: vi.fn(async () => undefined),
  }
  const driver = new RuntimeSuiteDriver({} as never, executor)
  const activeRun = run()
  const signal = new AbortController().signal

  await driver.cleanup(activeRun, signal)

  expect(executor.cleanupRun).toHaveBeenCalledWith(activeRun, signal)
})
