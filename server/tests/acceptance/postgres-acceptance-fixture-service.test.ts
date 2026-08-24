import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AcceptanceFixtureService } from '../../src/acceptance-fixture-service.js'
import type { AcceptanceSessionStopper } from '../../src/acceptance-fixture-shared.js'
import { AcceptanceRepository } from '../../src/acceptance-repository.js'
import {
  acceptanceCases,
  acceptanceRuns,
  agents,
  computers,
  repos,
  sessions,
  taskEvents,
  tasks,
} from '../../src/db/schema.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import {
  cleanupFixtureInput,
  createCaseFixture,
} from './postgres-acceptance-fixture-test-support.js'

let target: OpenTestDatabase
const cleanup = vi.fn()
const stop = vi.fn<AcceptanceSessionStopper['stopSession']>()
const fixtureService = () =>
  new AcceptanceFixtureService(
    target.database.orm,
    { cleanupTaskStorage: cleanup },
    { stopSession: stop },
  )
async function runningCase() {
  const repository = new AcceptanceRepository(target.database.orm)
  const identity = { instanceId: 'instance-1', platform: 'linux', arch: 'x64' } as const
  const [computer] = await target.database.orm
    .insert(computers)
    .values({
      name: 'Acceptance computer',
      daemonEndpoint: 'http://daemon.test',
      ...identity,
      createdAt: 1,
      updatedAt: 1,
    })
    .returning()
  const run = await repository.createRun({
    profile: 'quick',
    rounds: 1,
    targets: [
      {
        computerId: computer!.id,
        runtimeType: 'claude',
        model: { kind: 'builtin', modelId: 'sonnet' },
      },
    ],
    environment: {
      serverBuildId: 'server-build',
      computers: [
        {
          computerId: computer!.id,
          buildId: 'daemon-build',
          ...identity,
          runtimes: [{ runtimeType: 'claude', version: '1.0.0' }],
        },
      ],
    },
    now: 10,
  })
  await repository.transitionRun(run.id, ['queued'], 'running', 11)
  const acceptanceCase = await repository.createTargetCase({
    runId: run.id,
    targetIndex: 0,
    round: 1,
    scenario: 'kickoff',
    prompt: 'Reply after completing the requested action.',
    now: 12,
  })
  return { repository, run, acceptanceCase, computer: computer! }
}

beforeEach(async () => {
  target = await openTestDatabase('acceptance_fixture_service')
  cleanup.mockReset()
  stop.mockReset()
  stop.mockResolvedValue({ status: 'already_stopped' })
})

afterEach(async () => target.cleanup())

describe('acceptance fixture lifecycle service', () => {
  it('atomically creates a hidden Agent, systemTest Task, Session, case binding and ownership ledger', async () => {
    const { run, acceptanceCase, computer } = await runningCase()
    const service = fixtureService()
    const fixture = await createCaseFixture(service, run.id, acceptanceCase.id)
    expect(
      await service.createCaseFixture({ runId: run.id, caseId: acceptanceCase.id, now: 21 }),
    ).toEqual(fixture)
    expect(await target.database.orm.select().from(agents)).toEqual([
      expect.objectContaining({
        id: fixture.agentId,
        acceptanceRunId: run.id,
        computerId: computer.id,
        runtimeType: 'claude',
        builtinModel: 'sonnet',
      }),
    ])
    expect((await target.database.orm.select().from(repos))[0]).toMatchObject({
      repoType: 'systemTest',
    })
    expect(await target.database.orm.select().from(tasks)).toEqual([
      expect.objectContaining({
        id: fixture.taskId,
        agentIds: [fixture.agentId],
        executorAgentId: fixture.agentId,
        description: 'Temporary Task for Runtime acceptance verification.',
        status: 'open',
      }),
    ])
    expect(await target.database.orm.select().from(sessions)).toEqual([
      expect.objectContaining({
        id: fixture.sessionId,
        taskId: fixture.taskId,
        agentId: fixture.agentId,
        desiredState: 'active',
      }),
    ])
    expect((await target.database.orm.select().from(taskEvents))[0]).toMatchObject({
      taskId: fixture.taskId,
      type: 'task_created',
    })
    expect((await target.database.orm.select().from(acceptanceCases))[0]).toMatchObject({
      id: acceptanceCase.id,
      taskId: fixture.taskId,
      sessionId: fixture.sessionId,
    })
    expect((await target.database.orm.select().from(acceptanceRuns))[0]?.ownedResources).toEqual({
      agentIds: [fixture.agentId],
      tasks: [{ taskId: fixture.taskId, computerId: computer.id, daemonCleanup: 'pending' }],
      sessionIds: [fixture.sessionId],
      workfileIds: [],
    })
  })

  it('does not publish partial fixture rows when the run is no longer running', async () => {
    const { repository, run, acceptanceCase } = await runningCase()
    await repository.requestCancel(run.id, 20)
    const service = fixtureService()

    await expect(
      service.createCaseFixture({ runId: run.id, caseId: acceptanceCase.id, now: 21 }),
    ).rejects.toThrow('Acceptance run is not running')
    const emptyRows = [
      await target.database.orm.select().from(agents),
      await target.database.orm.select().from(tasks),
      await target.database.orm.select().from(sessions),
    ]
    expect(emptyRows).toEqual([[], [], []])
    expect((await repository.getRun(run.id))?.ownedResources).toEqual({
      agentIds: [],
      tasks: [],
      sessionIds: [],
      workfileIds: [],
    })
  })

  it('preserves all Server ownership while terminal ACK or Daemon cleanup is unavailable', async () => {
    const { run, acceptanceCase } = await runningCase()
    const service = fixtureService()
    const fixture = await createCaseFixture(service, run.id, acceptanceCase.id)

    stop.mockImplementationOnce(async (input) => {
      expect(input).toEqual({
        endpoint: 'http://daemon.test',
        sessionId: fixture.sessionId,
        reason: 'close',
        requestId: 'stop-1',
      })
      expect((await target.database.orm.select().from(sessions))[0]).toMatchObject({
        desiredState: 'ended',
        desiredReason: 'close',
      })
      expect((await target.database.orm.select().from(tasks))[0]).toMatchObject({
        status: 'closed',
      })
      throw new Error('OutcomeUnknown')
    })
    await expect(
      service.convergeSessionTerminal(cleanupFixtureInput(run.id, fixture, 'stop-1', 30)),
    ).rejects.toThrow('OutcomeUnknown')
    expect(
      await service.convergeSessionTerminal(cleanupFixtureInput(run.id, fixture, 'stop-2', 31)),
    ).toBe('awaiting-terminal')
    expect(stop).toHaveBeenCalledTimes(2)
    await expect(
      service.cleanupTaskStorage({
        runId: run.id,
        taskId: fixture.taskId,
        requestId: 'cleanup',
        now: 32,
      }),
    ).rejects.toThrow('terminal ACK')
    expect(cleanup).not.toHaveBeenCalled()

    await target.database.orm
      .update(sessions)
      .set({ lastStatus: 'ended', lastStatusAt: 31 })
      .where(eq(sessions.id, fixture.sessionId))
    cleanup.mockRejectedValueOnce(new Error('offline'))
    await expect(
      service.cleanupTaskStorage({
        runId: run.id,
        taskId: fixture.taskId,
        requestId: 'cleanup',
        now: 33,
      }),
    ).rejects.toThrow('offline')

    expect(await target.database.orm.select().from(tasks)).toHaveLength(1)
    expect(await target.database.orm.select().from(sessions)).toHaveLength(1)
    expect(await target.database.orm.select().from(agents)).toHaveLength(1)
    expect((await target.database.orm.select().from(acceptanceRuns))[0]?.ownedResources).toEqual(
      expect.objectContaining({
        tasks: [expect.objectContaining({ daemonCleanup: 'pending' })],
      }),
    )
  })

  it('marks every owned Session ended before a daemon failure can interrupt startup cleanup', async () => {
    const { repository, run, acceptanceCase } = await runningCase()
    const secondCase = await repository.createTargetCase({
      runId: run.id,
      targetIndex: 0,
      round: 1,
      scenario: 'follow-up-and-tool',
      prompt: 'Complete the follow-up action.',
      now: 13,
    })
    const service = fixtureService()
    await createCaseFixture(service, run.id, acceptanceCase.id)
    await createCaseFixture(service, run.id, secondCase.id)
    stop.mockRejectedValueOnce(new Error('daemon offline'))

    await expect(
      service.cleanupRun({ runId: run.id, requestId: 'startup-cleanup', now: 30 }),
    ).rejects.toThrow('daemon offline')

    expect(await target.database.orm.select().from(sessions)).toEqual([
      expect.objectContaining({ desiredState: 'ended', desiredReason: 'close' }),
      expect.objectContaining({ desiredState: 'ended', desiredReason: 'close' }),
    ])
  })
})
