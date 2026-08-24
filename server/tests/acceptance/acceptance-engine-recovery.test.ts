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
  provisioned = await createTestDatabase('acceptance_engine_recovery')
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

it('freezes an interrupted active run and cleans it before startup continues', async () => {
  const active = await repository.createRun({ ...input, now: 10 })
  await repository.transitionRun(active.id, ['queued'], 'running', 11)
  const cleanup = vi.fn(async () => undefined)
  const engine = new AcceptanceEngine(repository, { execute: vi.fn(), cleanup }, { now: () => 20 })

  await engine.recoverForStartup()

  expect(cleanup).toHaveBeenCalledWith(
    expect.objectContaining({ id: active.id }),
    expect.anything(),
  )
  expect(await repository.getRun(active.id)).toMatchObject({
    status: 'failed',
    error: { code: 'ServerRestarted' },
  })
})

it('preserves user cancellation as the terminal cause across Server restart', async () => {
  const active = await repository.createRun({ ...input, now: 10 })
  await repository.requestCancel(active.id, 11)
  const engine = new AcceptanceEngine(
    repository,
    { execute: vi.fn(), cleanup: vi.fn(async () => undefined) },
    { now: () => 20 },
  )

  await engine.recoverForStartup()

  expect(await repository.getRun(active.id)).toMatchObject({
    status: 'failed',
    error: { code: 'RunCancelled' },
  })
})

it('preserves a successful cleanup-pending run across Server restart', async () => {
  const active = await repository.createRun({ ...input, now: 10 })
  await repository.transitionRun(active.id, ['queued'], 'running', 11)
  await repository.transitionRun(active.id, ['running'], 'cleanup_pending', 12)
  const cleanup = vi.fn(async () => undefined)
  const engine = new AcceptanceEngine(repository, { execute: vi.fn(), cleanup }, { now: () => 20 })

  await engine.recoverForStartup()

  expect(cleanup).toHaveBeenCalledWith(
    expect.objectContaining({ id: active.id }),
    expect.anything(),
  )
  expect(await repository.getRun(active.id)).toMatchObject({ status: 'completed', error: null })
})

it('keeps startup cleanup pending and retries until the daemon confirms cleanup', async () => {
  const active = await repository.createRun({ ...input, now: 10 })
  await repository.transitionRun(active.id, ['queued'], 'running', 11)
  const cleanup = vi
    .fn<AcceptanceRunDriver['cleanup']>()
    .mockRejectedValueOnce(new Error('daemon offline'))
    .mockResolvedValue(undefined)
  const engine = new AcceptanceEngine(
    repository,
    { execute: vi.fn(), cleanup },
    {
      now: () => 20,
      cleanupRetryMs: 5,
    },
  )

  await engine.recoverForStartup()
  expect(await repository.getRun(active.id)).toMatchObject({
    status: 'cleanup_pending',
    error: { code: 'ServerRestarted' },
  })
  await waitForRun(active.id, 'failed')
  expect(cleanup).toHaveBeenCalledTimes(2)
  await engine.stop()
})

it('retains structured cleanup failure evidence after a later retry succeeds', async () => {
  const cleanup = vi
    .fn<AcceptanceRunDriver['cleanup']>()
    .mockRejectedValueOnce(new Error('daemon offline'))
    .mockResolvedValue(undefined)
  let now = 30
  const engine = new AcceptanceEngine(
    repository,
    { execute: vi.fn(), cleanup },
    {
      now: () => now++,
      cleanupRetryMs: 5,
    },
  )

  const started = await engine.start(input)
  const completed = await waitForRun(started.id, 'completed')

  expect(cleanup).toHaveBeenCalledTimes(2)
  expect(completed.cleanup).toMatchObject({
    failureCount: 1,
    lastFailure: { error: { code: 'CleanupFailed', message: 'daemon offline' } },
    confirmedAt: expect.any(Number),
  })
  await engine.stop()
})

it('persists the execution failure before cleanup so restart keeps the original cause', async () => {
  const cleanupStarted = Promise.withResolvers<void>()
  const engine = new AcceptanceEngine(repository, {
    execute: async () => {
      throw new Error('driver failed')
    },
    cleanup: async (_run, signal) => {
      cleanupStarted.resolve()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    },
  })

  const started = await engine.start(input)
  await cleanupStarted.promise
  expect(await repository.getRun(started.id)).toMatchObject({
    status: 'cleanup_pending',
    error: { code: 'AcceptanceEngineFailed', message: 'driver failed' },
  })
  await engine.stop()
})

it('stops active work without consuming the restart recovery state', async () => {
  const executeStarted = Promise.withResolvers<void>()
  const executeStopped = Promise.withResolvers<void>()
  const cleanup = vi.fn(async () => undefined)
  const engine = new AcceptanceEngine(repository, {
    execute: async (_run, signal) => {
      executeStarted.resolve()
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            executeStopped.resolve()
            resolve()
          },
          { once: true },
        ),
      )
    },
    cleanup,
  })

  const started = await engine.start(input)
  await executeStarted.promise
  await engine.stop()
  await executeStopped.promise

  expect(await repository.getRun(started.id)).toMatchObject({ status: 'running' })
  expect(cleanup).not.toHaveBeenCalled()
})

it('does not record graceful shutdown as a cleanup failure', async () => {
  const cleanupStarted = Promise.withResolvers<void>()
  const engine = new AcceptanceEngine(repository, {
    execute: vi.fn(),
    cleanup: async (_run, signal) => {
      cleanupStarted.resolve()
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    },
  })

  const started = await engine.start(input)
  await cleanupStarted.promise
  await engine.stop()

  expect(await repository.getRun(started.id)).toMatchObject({
    status: 'cleanup_pending',
    cleanup: { failureCount: 0, lastFailure: null },
  })
})

it('waits for an already-running cleanup retry before stop resolves', async () => {
  const active = await repository.createRun({ ...input, now: 10 })
  await repository.transitionRun(active.id, ['queued'], 'running', 11)
  const retryStarted = Promise.withResolvers<void>()
  const releaseRetry = Promise.withResolvers<void>()
  const retryFinished = Promise.withResolvers<void>()
  const cleanup = vi
    .fn<AcceptanceRunDriver['cleanup']>()
    .mockRejectedValueOnce(new Error('daemon offline'))
    .mockImplementationOnce(async () => {
      retryStarted.resolve()
      await releaseRetry.promise
      retryFinished.resolve()
    })
  const engine = new AcceptanceEngine(
    repository,
    { execute: vi.fn(), cleanup },
    {
      now: () => 20,
      cleanupRetryMs: 5,
    },
  )

  await engine.recoverForStartup()
  await retryStarted.promise

  const stop = engine.stop()
  const resolvedBeforeCleanup = await Promise.race([
    stop.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 20)),
  ])
  releaseRetry.resolve()
  await Promise.all([stop, retryFinished.promise])
  expect(resolvedBeforeCleanup).toBe(false)
})
