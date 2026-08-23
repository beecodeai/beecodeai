import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AcceptanceFixtureService } from '../../src/acceptance-fixture-service.js'
import type { AcceptanceSessionStopper } from '../../src/acceptance-fixture-shared.js'
import { AcceptanceRepository } from '../../src/acceptance-repository.js'
import {
  acceptanceRuns,
  agents,
  computers,
  sessions,
  taskEvents,
  tasks,
  workfiles,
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
  target = await openTestDatabase('acceptance_fixture_cleanup')
  cleanup.mockReset()
  stop.mockReset()
  stop.mockResolvedValue({ status: 'already_stopped' })
})

afterEach(async () => target.cleanup())

it('deletes exact run-owned Server rows only after confirmed Daemon cleanup and is idempotent', async () => {
  const { repository, run, acceptanceCase, computer } = await runningCase()
  const secondCase = await repository.createTargetCase({
    runId: run.id,
    targetIndex: 0,
    round: 1,
    scenario: 'follow-up-and-tool',
    prompt: 'Complete the follow-up action.',
    now: 13,
  })
  cleanup
    .mockResolvedValueOnce({ status: 'cleaned' })
    .mockResolvedValueOnce({ status: 'already-cleaned' })
    .mockResolvedValueOnce({ status: 'cleaned' })
    .mockResolvedValueOnce({ status: 'already-cleaned' })
  const service = fixtureService()
  const fixture = await createCaseFixture(service, run.id, acceptanceCase.id)
  const secondFixture = await createCaseFixture(service, run.id, secondCase.id)
  expect(secondFixture.agentId).toBe(fixture.agentId)
  const recordedWorkfiles = await target.database.orm
    .insert(workfiles)
    .values(
      ['report.md', 'result.txt'].map((filename) => ({
        computerId: computer.id,
        sourceTaskId: fixture.taskId,
        sourceAgentId: fixture.agentId,
        canonicalPath: `/acceptance/${filename}`,
        filename,
        extension: filename.split('.')[1]!,
        createdAt: 21,
      })),
    )
    .returning({ id: workfiles.id })
  for (const { id } of recordedWorkfiles)
    await service.recordWorkfile({
      runId: run.id,
      taskId: fixture.taskId,
      workfileId: id,
      now: 22,
    })
  await service.convergeSessionTerminal(cleanupFixtureInput(run.id, fixture, 'stop', 30))
  await target.database.orm
    .update(sessions)
    .set({ desiredState: 'ended', lastStatus: 'ended', lastStatusAt: 31 })

  expect(
    await service.cleanupTaskStorage({
      runId: run.id,
      taskId: fixture.taskId,
      requestId: 'cleanup',
      now: 32,
    }),
  ).toBe('cleaned')
  expect((await repository.getRun(run.id))?.updatedAt).toBe(32)
  await expect(
    service.deleteConfirmedFixture({ runId: run.id, taskId: fixture.taskId }),
  ).rejects.toThrow('idempotence')
  expect(
    await service.cleanupFixture(cleanupFixtureInput(run.id, fixture, 'cleanup-confirm', 32)),
  ).toBe('deleted')
  expect(await target.database.orm.select().from(agents)).toHaveLength(1)
  expect(cleanup).toHaveBeenNthCalledWith(1, {
    endpoint: 'http://daemon.test',
    taskId: fixture.taskId,
    requestId: 'cleanup',
  })
  expect(
    await service.cleanupFixture(cleanupFixtureInput(run.id, fixture, 'cleanup-retry', 40)),
  ).toBe('already-deleted')
  await service.cleanupRun({ runId: run.id, requestId: 'run-cleanup', now: 41 })
  await service.cleanupRun({ runId: run.id, requestId: 'run-cleanup-retry', now: 42 })
  expect(cleanup).toHaveBeenCalledTimes(4)
  expect(await target.database.orm.select().from(tasks)).toEqual([])
  expect(await target.database.orm.select().from(taskEvents)).toEqual([])
  expect(await target.database.orm.select().from(sessions)).toEqual([])
  expect(await target.database.orm.select().from(workfiles)).toEqual([])
  expect(await target.database.orm.select().from(agents)).toEqual([])
  expect((await target.database.orm.select().from(acceptanceRuns))[0]?.ownedResources).toEqual(
    expect.objectContaining({
      agentIds: [fixture.agentId],
      sessionIds: [fixture.sessionId, secondFixture.sessionId],
      workfileIds: recordedWorkfiles.map(({ id }) => id).sort((left, right) => left - right),
      tasks: [fixture, secondFixture].map(({ taskId, computerId }) => ({
        taskId,
        computerId,
        daemonCleanup: 'already-cleaned',
      })),
    }),
  )
})
