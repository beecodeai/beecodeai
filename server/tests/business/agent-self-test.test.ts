import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import { runAgentSelfTest } from '../../src/agent-self-test.js'
import { openDatabase } from '../../src/db/database.js'
import type { HandlerCtx } from '../../src/rpc.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function systemTestRepoId(db: Database.Database): number {
  const row = db.prepare("SELECT id FROM repos WHERE repoType='systemTest'").get() as
    | { id: number }
    | undefined
  if (!row) throw new Error('system test repo missing')
  return row.id
}

function selfTestNonce(description: string): string {
  const match = description.match(/--content ([0-9a-f-]{36})/)
  if (!match) throw new Error('self-test description is missing the nonce command')
  return match[1]
}

async function completeSelfTestRelay(
  db: Database.Database,
  agentId: number,
  sessionId: number,
  requestId: string,
  controller: AbortController,
  sendFrame: (value: unknown) => Promise<void>,
  beforeCompletion: () => Promise<void> = async () => {},
) {
  await sendFrame({
    type: 'subscribe-response',
    requestId,
    ok: true,
    result: { status: 'idle' },
  })
  await beforeCompletion()
  const task = db
    .prepare(
      'SELECT taskId,description FROM sessions JOIN tasks ON tasks.id=sessions.taskId WHERE sessions.id=?',
    )
    .get(sessionId) as { taskId: number; description: string }
  db.prepare(
    "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(?,'comment',?,'agent',?,2,?)",
  ).run(task.taskId, agentId, task.taskId, selfTestNonce(task.description))
  await sendFrame({
    type: 'session-event',
    event: {
      type: 'turn-ended',
      sessionId,
      seq: 1,
      data: { type: 'turn-ended', outcome: 'completed' },
    },
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 150))
  await sendFrame({
    type: 'session-event',
    event: {
      type: 'session-terminal',
      sessionId,
      seq: 2,
      data: { type: 'session-terminal', reason: 'closed' },
    },
  })
  await new Promise<void>((resolve) =>
    controller.signal.addEventListener('abort', () => resolve(), { once: true }),
  )
}

it('orchestrates nonce, completed turn, single stop, terminal, ACK, cleanup and hard-delete', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES(1,'C','http://daemon',NULL,1,1); INSERT INTO agents VALUES(1,1,'A','',NULL,'claude','',NULL,1,1);`,
  )
  let advertisedEventId: number | null = null
  const daemonClient = {
    ensure: vi.fn(async (_endpoint: string, { taskId }: { taskId: number }) => {
      advertisedEventId = (
        db.prepare('SELECT lastEventId FROM tasks WHERE id=?').get(taskId) as {
          lastEventId: number | null
        }
      ).lastEventId
      return { status: 'accepted', lastStatus: 'preparing' }
    }),
    eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
    status: vi.fn(async (_endpoint: string, sessionIds: string[]) => ({
      sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
    })),
    stop: vi.fn(async () => ({ status: 'stopped' })),
    transient: vi.fn(async () => ({ status: 'cleaned' })),
  }
  const ctx = {
    requestId: 'r',
    deps: {
      db: database,
      daemonClient,
      statusProjector: { acknowledgedStatus: vi.fn(() => 'ended') },
    },
  } as unknown as HandlerCtx
  const relay = vi.fn(
    async (
      _deps,
      sessionId: number,
      _lastSeq,
      requestId,
      controller: AbortController,
      sendFrame: (value: unknown) => Promise<void>,
    ) => {
      await sendFrame({
        type: 'subscribe-response',
        requestId,
        ok: true,
        result: { status: 'idle' },
      })
      const task = db
        .prepare(
          'SELECT taskId,description FROM sessions JOIN tasks ON tasks.id=sessions.taskId WHERE sessions.id=?',
        )
        .get(sessionId) as { taskId: number; description: string }
      db.prepare(
        "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(?,'comment',1,'agent',?,2,?)",
      ).run(task.taskId, task.taskId, selfTestNonce(task.description))
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'turn-ended',
          sessionId,
          seq: 1,
          data: { type: 'turn-ended', outcome: 'completed' },
        },
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 150))
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'session-terminal',
          sessionId,
          seq: 2,
          data: { type: 'session-terminal', reason: 'closed' },
        },
      })
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(), { once: true }),
      )
    },
  )
  const result = await runAgentSelfTest(ctx, 1, 2_000, relay)
  expect(advertisedEventId).toEqual(expect.any(Number))
  expect(result.sessionId).toEqual(expect.any(Number))
  expect(result).toMatchObject({
    ok: true,
    commentObserved: true,
    turnCompleted: true,
    terminalClosed: true,
    statusAcked: true,
    relayDrained: true,
    daemonCleaned: true,
    hiddenRecordsDeleted: true,
  })
  expect(daemonClient.stop).toHaveBeenCalledTimes(1)
  expect(daemonClient.transient).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT 1 FROM tasks WHERE id=?').get(result.taskId)).toBeUndefined()
  expect(db.prepare('SELECT repoType FROM repos WHERE id=?').get(systemTestRepoId(db))).toEqual({
    repoType: 'systemTest',
  })
})

it('runs two self-tests for the same Agent concurrently with isolated sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-concurrent-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES(1,'C','http://daemon',NULL,1,1); INSERT INTO agents VALUES(1,1,'A','',NULL,'claude','',NULL,1,1);`,
  )
  const ensure = vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
    stop = vi.fn(async () => ({ status: 'stopped' })),
    cleanup = vi.fn(async () => ({ status: 'cleaned' })),
    daemonClient = {
      ensure,
      eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
      status: vi.fn(async (_endpoint: string, sessionIds: string[]) => ({
        sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
      })),
      stop,
      transient: cleanup,
    }
  const relayedSessions = new Set<string>()
  let releaseRelays = () => {}
  const relayGate = new Promise<void>((resolve) => {
    releaseRelays = resolve
  })
  const releaseTimeout = setTimeout(releaseRelays, 100)
  const relay = vi.fn(
    async (
      _deps,
      sessionId: number,
      _lastSeq,
      requestId: string,
      controller: AbortController,
      sendFrame: (value: unknown) => Promise<void>,
    ) => {
      await completeSelfTestRelay(db, 1, sessionId, requestId, controller, sendFrame, async () => {
        relayedSessions.add(sessionId)
        if (relayedSessions.size === 2) releaseRelays()
        await relayGate
      })
    },
  )
  const deps = {
    db: database,
    daemonClient,
    statusProjector: { acknowledgedStatus: vi.fn(() => 'ended') },
  }
  const results = await Promise.allSettled([
    runAgentSelfTest({ requestId: 'r1', deps } as unknown as HandlerCtx, 1, 2_000, relay),
    runAgentSelfTest({ requestId: 'r2', deps } as unknown as HandlerCtx, 1, 2_000, relay),
  ])
  clearTimeout(releaseTimeout)

  expect(results.every((result) => result.status === 'fulfilled')).toBe(true)
  const fulfilled = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  )
  expect(new Set(fulfilled.map((result) => result.taskId))).toHaveLength(2)
  expect(new Set(fulfilled.map((result) => result.sessionId))).toHaveLength(2)
  expect(new Set(fulfilled.map((result) => result.agentComment))).toHaveLength(2)
  expect(relayedSessions).toEqual(new Set(fulfilled.map((result) => result.sessionId)))
  expect(stop.mock.calls.map((call) => call[1].sessionId).sort()).toEqual(
    fulfilled.map((result) => result.sessionId).sort(),
  )
  expect(cleanup.mock.calls.map((call) => (call[2] as { taskId: number }).taskId).sort()).toEqual(
    fulfilled.map((result) => result.taskId).sort(),
  )
  expect(
    db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(systemTestRepoId(db)),
  ).toEqual({ count: 0 })
})

it('preserves unknown hidden records without blocking a later independent self-test', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-unknown-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES(1,'C','http://daemon',NULL,1,1); INSERT INTO agents VALUES(1,1,'A','',NULL,'claude','',NULL,1,1);`,
  )
  const cleanup = vi.fn(async () => {
    throw new Error('response dropped')
  })
  const ctx = {
    requestId: 'r',
    deps: {
      db: database,
      daemonClient: {
        ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
        eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
        status: vi.fn(async (_endpoint: string, sessionIds: string[]) => ({
          sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
        })),
        stop: vi.fn(async () => ({ status: 'stopped' })),
        transient: cleanup,
      },
      statusProjector: { acknowledgedStatus: vi.fn(() => undefined) },
    },
  } as unknown as HandlerCtx
  let relayAborted = false
  const relay = vi.fn(
    async (
      _deps,
      sessionId: number,
      _lastSeq,
      requestId,
      controller: AbortController,
      sendFrame: (value: unknown) => Promise<void>,
    ) => {
      await sendFrame({
        type: 'subscribe-response',
        requestId,
        ok: true,
        result: { status: 'idle' },
      })
      const task = db
        .prepare(
          'SELECT taskId,description FROM sessions JOIN tasks ON tasks.id=sessions.taskId WHERE sessions.id=?',
        )
        .get(sessionId) as { taskId: number; description: string }
      db.prepare(
        "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(?,'comment',1,'agent',?,2,?)",
      ).run(task.taskId, task.taskId, selfTestNonce(task.description))
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'turn-ended',
          sessionId,
          seq: 1,
          data: { type: 'turn-ended', outcome: 'completed' },
        },
      })
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'session-terminal',
          sessionId,
          seq: 2,
          data: { type: 'session-terminal', reason: 'closed' },
        },
      })
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener(
          'abort',
          () => {
            relayAborted = true
            resolve()
          },
          { once: true },
        ),
      )
    },
  )
  await expect(runAgentSelfTest(ctx, 1, 30, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(relayAborted).toBe(true)
  expect(
    db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(systemTestRepoId(db)),
  ).toEqual({ count: 1 })
  const retained = db
    .prepare(
      'SELECT tasks.id AS taskId,sessions.id AS sessionId FROM tasks JOIN sessions ON sessions.taskId=tasks.id WHERE tasks.repoId=?',
    )
    .get(systemTestRepoId(db)) as { taskId: number; sessionId: number }
  const successfulCleanup = vi.fn(async () => ({ status: 'cleaned' }))
  const successfulCtx = {
    requestId: 'r-success',
    deps: {
      db: database,
      daemonClient: {
        ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
        eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
        status: vi.fn(async (_endpoint: string, sessionIds: string[]) => ({
          sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
        })),
        stop: vi.fn(async () => ({ status: 'stopped' })),
        transient: successfulCleanup,
      },
      statusProjector: { acknowledgedStatus: vi.fn(() => 'ended') },
    },
  } as unknown as HandlerCtx
  const successfulRelay = vi.fn(
    async (
      _deps,
      sessionId: number,
      _lastSeq,
      requestId,
      controller: AbortController,
      sendFrame: (value: unknown) => Promise<void>,
    ) => {
      await completeSelfTestRelay(db, 1, sessionId, requestId, controller, sendFrame)
    },
  )

  const result = await runAgentSelfTest(successfulCtx, 1, 2_000, successfulRelay)

  expect(result.taskId).not.toBe(retained.taskId)
  expect(result.sessionId).not.toBe(retained.sessionId)
  expect(successfulCleanup).toHaveBeenCalledWith(
    'http://daemon',
    'task/cleanup',
    { taskId: result.taskId },
    expect.anything(),
    'r-success',
    undefined,
    2_000,
  )
  expect(db.prepare('SELECT id FROM tasks WHERE id=?').get(retained.taskId)).toEqual({
    id: retained.taskId,
  })
  expect(db.prepare('SELECT id FROM sessions WHERE id=?').get(retained.sessionId)).toEqual({
    id: retained.sessionId,
  })
  expect(db.prepare('SELECT id FROM tasks WHERE id=?').get(result.taskId)).toBeUndefined()
})

it.each(['subscription-error', 'early-eof', 'reader-error'] as const)(
  'fails closed and drains relay %s without cleanup replay',
  async (failure) => {
    const root = mkdtempSync(join(tmpdir(), `agent-self-test-relay-${failure}-`)),
      database = openDatabase(join(root, 'db.sqlite')),
      db = database.sqlite
    cleanups.push(() => {
      database.close()
      rmSync(root, { recursive: true, force: true })
    })
    db.exec(
      `INSERT INTO computers VALUES(1,'C','http://daemon',NULL,1,1); INSERT INTO agents VALUES(1,1,'A','',NULL,'claude','',NULL,1,1);`,
    )
    const cleanup = vi.fn(async () => ({ status: 'cleaned' })),
      eventsAvailable = vi.fn(async () => ({ status: 'accepted' }))
    const ctx = {
      requestId: 'r',
      deps: {
        db: database,
        daemonClient: {
          ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
          eventsAvailable,
          status: vi.fn(async (_endpoint: string, sessionIds: string[]) => ({
            sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
          })),
          transient: cleanup,
        },
        statusProjector: { acknowledgedStatus: vi.fn(() => undefined) },
      },
    } as unknown as HandlerCtx
    const relay = vi.fn(
      async (
        _deps,
        _sessionId,
        _lastSeq,
        requestId: string,
        _controller,
        sendFrame: (value: unknown) => Promise<void>,
      ) => {
        if (failure === 'reader-error') throw new Error('invalid SSE sequence')
        await sendFrame({
          type: 'subscribe-response',
          requestId,
          ok: failure !== 'subscription-error',
          ...(failure === 'subscription-error'
            ? { error: { code: 'MessageStoreNotFound', message: 'Message store not found' } }
            : { result: { status: 'idle' } }),
        })
      },
    )
    await expect(runAgentSelfTest(ctx, 1, 100, relay)).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(cleanup).toHaveBeenCalledTimes(1)
    if (failure === 'subscription-error') expect(eventsAvailable).not.toHaveBeenCalled()
    expect(
      db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(systemTestRepoId(db)),
    ).toEqual({ count: 0 })
  },
)

it('does not retry a timed out cleanup mutation and preserves unknown state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-cleanup-timeout-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES(1,'C','http://daemon',NULL,1,1); INSERT INTO agents VALUES(1,1,'A','',NULL,'claude','',NULL,1,1);`,
  )
  const cleanup = vi.fn(async () => {
    throw new DOMException('timed out', 'TimeoutError')
  })
  const ctx = {
    requestId: 'r',
    deps: {
      db: database,
      daemonClient: {
        ensure: vi.fn(async () => {
          throw new Error('ensure unknown')
        }),
        transient: cleanup,
      },
      statusProjector: { acknowledgedStatus: vi.fn(() => undefined) },
    },
  } as unknown as HandlerCtx
  const relay = vi.fn(async () => undefined)
  await expect(runAgentSelfTest(ctx, 1, 100, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(
    db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(systemTestRepoId(db)),
  ).toEqual({ count: 1 })
})
