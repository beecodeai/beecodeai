import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AcceptanceRunRecord } from '../../src/acceptance-contract.js'
import { AcceptanceEngine, type AcceptanceRunDriver } from '../../src/acceptance-engine.js'
import { AcceptanceRepository } from '../../src/acceptance-repository.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

let provisioned: TestDatabase
let database: ServerDatabase
let repository: AcceptanceRepository

const input = {
  profile: 'quick' as const,
  rounds: 1 as const,
  targets: [
    {
      computerId: 1,
      runtimeType: 'claude' as const,
      model: { kind: 'builtin' as const, modelId: 'sonnet' },
    },
  ],
  environment: {
    serverBuildId: 'server-build',
    computers: [
      {
        computerId: 1,
        instanceId: 'instance-1',
        buildId: 'daemon-build',
        platform: 'linux',
        arch: 'x64',
        runtimes: [{ runtimeType: 'claude' as const, version: '1.0.0' }],
      },
    ],
  },
}

beforeEach(async () => {
  provisioned = await createTestDatabase('acceptance_engine')
  database = await openDatabase(provisioned.appUrl)
  repository = new AcceptanceRepository(database.orm)
})

afterEach(async () => {
  await database.close()
  await provisioned.drop()
})

async function waitForRun(runId: number, status: AcceptanceRunRecord['status']) {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const run = await repository.getRun(runId)
    if (run?.status === status) return run
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`run ${runId} did not reach ${status}`)
}

it('runs cases asynchronously and reaches completed only after cleanup', async () => {
  const order: string[] = []
  const driver: AcceptanceRunDriver = {
    execute: async (run) => {
      order.push('execute')
      const acceptanceCase = await repository.createTargetCase({
        runId: run.id,
        targetIndex: 0,
        round: 1,
        scenario: 'kickoff',
        prompt: 'Reply with the nonce.',
        now: 20,
      })
      await repository.startCase(run.id, acceptanceCase.id, 21)
      await repository.finishCase({
        runId: run.id,
        caseId: acceptanceCase.id,
        status: 'passed',
        evidence: { nonce: 'proof' },
        now: 22,
      })
    },
    cleanup: async () => {
      order.push('cleanup')
    },
  }
  let now = 10
  const engine = new AcceptanceEngine(repository, driver, { now: () => now++ })

  const started = await engine.start(input)
  expect(started.status).toBe('queued')
  const completed = await waitForRun(started.id, 'completed')

  expect(order).toEqual(['execute', 'cleanup'])
  expect(completed.summary).toEqual({ total: 1, passed: 1, failed: 0, formalEligible: false })
})

it('persists cancelling before abort and rejects late case evidence', async () => {
  let caseId = 0
  let evidenceCommitted: unknown
  const executeStarted = Promise.withResolvers<void>()
  const driver: AcceptanceRunDriver = {
    execute: async (run, signal) => {
      const acceptanceCase = await repository.createTargetCase({
        runId: run.id,
        targetIndex: 0,
        round: 1,
        scenario: 'kickoff',
        prompt: 'Reply with the nonce.',
        now: 20,
      })
      caseId = acceptanceCase.id
      await repository.startCase(run.id, caseId, 21)
      executeStarted.resolve()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
      evidenceCommitted = await repository.finishCase({
        runId: run.id,
        caseId,
        status: 'passed',
        evidence: { late: true },
        now: 22,
      })
    },
    cleanup: vi.fn(async () => undefined),
  }
  let now = 10
  const engine = new AcceptanceEngine(repository, driver, { now: () => now++ })
  const started = await engine.start(input)
  await executeStarted.promise

  const cancelling = await engine.cancel(started.id)
  expect(cancelling.status).toBe('cancelling')
  const failed = await waitForRun(started.id, 'failed')

  expect(evidenceCommitted).toBeNull()
  expect((await repository.listCases(started.id))[0]).toMatchObject({
    status: 'failed',
    error: { code: 'RunCancelled' },
  })
  expect(failed.error).toMatchObject({ code: 'RunCancelled' })
})

it('returns the current terminal run when cancellation arrives after completion', async () => {
  const run = await repository.createRun({ ...input, now: 10 })
  await repository.transitionRun(run.id, ['queued'], 'running', 11)
  await repository.transitionRun(run.id, ['running'], 'cleanup_pending', 12)
  await repository.transitionRun(run.id, ['cleanup_pending'], 'completed', 13)
  const engine = new AcceptanceEngine(repository, {
    execute: vi.fn(),
    cleanup: vi.fn(),
  })

  await expect(engine.cancel(run.id)).resolves.toMatchObject({ status: 'completed' })
})
