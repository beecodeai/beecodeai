import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ACCEPTANCE_ACTIVE_STATUSES,
  type AcceptanceRunCreate,
} from '../../src/acceptance-contract.js'
import { AcceptanceRepository } from '../../src/acceptance-repository.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { acceptanceCases, acceptanceRuns } from '../../src/db/schema.js'
import { RpcError } from '../../src/errors.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

let provisioned: TestDatabase
let db: ServerDatabase

const target = {
  computerId: 1,
  runtimeType: 'claude' as const,
  model: { kind: 'builtin' as const, modelId: 'sonnet' },
}

function runInput(now = 100): AcceptanceRunCreate {
  return {
    profile: 'quick',
    rounds: 1,
    targets: [target],
    environment: {
      serverBuildId: 'server-build',
      computers: [
        {
          computerId: 1,
          instanceId: 'daemon-instance',
          buildId: 'daemon-build',
          platform: 'linux',
          arch: 'x64',
          runtimes: [{ runtimeType: 'claude', version: '1.0.0' }],
        },
      ],
    },
    now,
  }
}

beforeEach(async () => {
  provisioned = await createTestDatabase('acceptance_repository')
  db = await openDatabase(provisioned.appUrl)
})

afterEach(async () => {
  await db.close()
  await provisioned.drop()
})

describe('acceptance run repository', () => {
  it('allows exactly one active run under concurrent inserts and returns its summary', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const results = await Promise.allSettled([
      repository.createRun(runInput(100)),
      repository.createRun(runInput(101)),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected')
    expect(rejected?.status).toBe('rejected')
    if (rejected?.status !== 'rejected') throw new Error('Expected one rejected run')
    expect(rejected.reason).toBeInstanceOf(RpcError)
    expect(rejected.reason).toMatchObject({
      code: 'RunAlreadyActive',
      data: { profile: 'quick', rounds: 1, status: 'queued' },
    })

    const rows = await db.orm.select().from(acceptanceRuns)
    expect(rows).toHaveLength(1)
    expect(ACCEPTANCE_ACTIVE_STATUSES).toContain(rows[0]?.status)
  })

  it('enforces the declared run state machine with compare-and-set transitions', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun(runInput())

    expect(await repository.transitionRun(run.id, ['queued'], 'running', 110)).toMatchObject({
      status: 'running',
      startedAt: 110,
    })
    expect(await repository.transitionRun(run.id, ['queued'], 'running', 111)).toBeNull()
    expect(
      await repository.transitionRun(run.id, ['running'], 'cleanup_pending', 120),
    ).toMatchObject({ status: 'cleanup_pending' })
    expect(
      await repository.transitionRun(run.id, ['cleanup_pending'], 'completed', 130),
    ).toMatchObject({ status: 'completed', completedAt: 130 })
    await expect(repository.transitionRun(run.id, ['completed'], 'running', 140)).rejects.toThrow(
      'Illegal acceptance run transition',
    )
  })

  it('serializes cancellation against case evidence and rejects evidence after cancellation wins', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun(runInput())
    await repository.transitionRun(run.id, ['queued'], 'running', 110)
    const acceptanceCase = await repository.createTargetCase({
      runId: run.id,
      targetIndex: 0,
      round: 1,
      scenario: 'kickoff',
      prompt: 'Create the requested file.',
      now: 120,
    })
    await repository.startCase(run.id, acceptanceCase.id, 121)

    const cancel = repository.requestCancel(run.id, 130)
    const evidence = repository.finishCase({
      runId: run.id,
      caseId: acceptanceCase.id,
      status: 'passed',
      evidence: { nonce: 'proof' },
      now: 131,
    })
    const [cancelled, evidenceCommitted] = await Promise.all([cancel, evidence])

    expect(cancelled).toMatchObject({ status: 'cancelling' })
    expect(evidenceCommitted).toBeNull()
    const [row] = await db.orm.select().from(acceptanceCases)
    expect(row).toMatchObject({ status: 'running', evidence: null })
  })

  it('requires structured error evidence when a running case fails', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun(runInput())
    await repository.transitionRun(run.id, ['queued'], 'running', 110)
    const acceptanceCase = await repository.createTargetCase({
      runId: run.id,
      targetIndex: 0,
      round: 1,
      scenario: 'kickoff',
      prompt: 'Create the requested file.',
      now: 120,
    })
    await repository.startCase(run.id, acceptanceCase.id, 121)

    await expect(
      repository.finishCase({
        runId: run.id,
        caseId: acceptanceCase.id,
        status: 'failed',
        now: 130,
      }),
    ).rejects.toThrow()
  })

  it('uses stable target and computer case keys across retries', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun({ ...runInput(), profile: 'full' })
    await repository.transitionRun(run.id, ['queued'], 'running', 105)
    const targetCase = {
      runId: run.id,
      targetIndex: 0,
      round: 1 as const,
      scenario: 'kickoff' as const,
      prompt: 'Create the requested file.',
      now: 110,
    }
    const computerCase = {
      runId: run.id,
      computerId: 1,
      representativeTargetIndex: 0,
      scenario: 'daemon-crash-and-resume' as const,
      prompt: 'Continue with the original context.',
      now: 110,
    }

    const firstTarget = await repository.createTargetCase(targetCase)
    const retriedTarget = await repository.createTargetCase({ ...targetCase, now: 120 })
    const firstComputer = await repository.createComputerCase(computerCase)
    const retriedComputer = await repository.createComputerCase({ ...computerCase, now: 120 })

    expect(retriedTarget.id).toBe(firstTarget.id)
    expect(retriedComputer.id).toBe(firstComputer.id)
    expect(await db.orm.select().from(acceptanceCases)).toHaveLength(2)
  })

  it('rejects orphan and out-of-range case definitions in the application layer', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun(runInput())

    await expect(
      repository.createTargetCase({
        runId: run.id + 1,
        targetIndex: 0,
        round: 1,
        scenario: 'kickoff',
        prompt: 'orphan',
        now: 110,
      }),
    ).rejects.toThrow('Acceptance run not found')
    await repository.transitionRun(run.id, ['queued'], 'running', 115)
    await expect(
      repository.createTargetCase({
        runId: run.id,
        targetIndex: 1,
        round: 1,
        scenario: 'kickoff',
        prompt: 'wrong target',
        now: 110,
      }),
    ).rejects.toThrow('target index')
  })

  it('serializes ownership-ledger mutations without losing concurrent additions', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun(runInput())

    await Promise.all([
      repository.updateOwnedResources(
        run.id,
        ['queued'],
        (current) => ({
          ...current,
          agentIds: [...current.agentIds, 10],
        }),
        110,
      ),
      repository.updateOwnedResources(
        run.id,
        ['queued'],
        (current) => ({
          ...current,
          agentIds: [...current.agentIds, 11],
        }),
        111,
      ),
    ])

    expect((await repository.getRun(run.id))?.ownedResources.agentIds.sort()).toEqual([10, 11])
  })

  it('fails every unfinished case before a cancelled run becomes terminal', async () => {
    const repository = new AcceptanceRepository(db.orm)
    const run = await repository.createRun(runInput())
    await repository.transitionRun(run.id, ['queued'], 'running', 110)
    await repository.createTargetCase({
      runId: run.id,
      targetIndex: 0,
      round: 1,
      scenario: 'kickoff',
      prompt: 'Create the requested file.',
      now: 120,
    })
    await repository.requestCancel(run.id, 130)

    await repository.failUnfinishedCases(run.id, { code: 'RunCancelled' }, 140)
    await repository.transitionRun(run.id, ['cancelling'], 'cleanup_pending', 150)
    await repository.transitionRun(run.id, ['cleanup_pending'], 'failed', 160, {
      code: 'RunCancelled',
      message: 'Acceptance run was cancelled',
    })

    const [row] = await db.orm.select().from(acceptanceCases)
    expect(row).toMatchObject({
      status: 'failed',
      error: { code: 'RunCancelled' },
      completedAt: 140,
    })
  })
})
