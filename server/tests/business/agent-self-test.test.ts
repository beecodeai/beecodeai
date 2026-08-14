import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runAgentSelfTest, SYSTEM_TEST_REPO_ID } from '../../src/agent-self-test.js'
import { openDatabase } from '../../src/db/database.js'
import type { HandlerCtx } from '../../src/rpc.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function selfTestNonce(description: string): string {
  const match = description.match(/--content ([0-9a-f-]{36})/)
  if (!match) throw new Error('self-test description is missing the nonce command')
  return match[1]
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
    `INSERT INTO computers VALUES('c','C','http://daemon',NULL,1,1); INSERT INTO agents VALUES('a','c','A','',NULL,'claude','',NULL,1,1);`,
  )
  let advertisedEventId: number | null = null
  const daemonClient = {
    ensure: vi.fn(async (_endpoint: string, { taskId }: { taskId: string }) => {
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
    cleanup: vi.fn(async () => ({ status: 'cleaned' })),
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
      sessionId: string,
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
        .get(sessionId) as { taskId: string; description: string }
      db.prepare(
        "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,'comment','a','agent',?,2,?)",
      ).run(
        task.taskId,
        task.taskId,
        JSON.stringify({ content: selfTestNonce(task.description) }),
      )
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
  const result = await runAgentSelfTest(ctx, 'a', 2_000, relay)
  expect(advertisedEventId).toEqual(expect.any(Number))
  expect(result.sessionId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  )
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
  expect(daemonClient.cleanup).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT 1 FROM tasks WHERE id=?').get(result.taskId)).toBeUndefined()
  expect(db.prepare('SELECT repoType FROM repos WHERE id=?').get(SYSTEM_TEST_REPO_ID)).toEqual({
    repoType: 'systemTest',
  })
})

it('preserves hidden records and lock when cleanup response is unknown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-unknown-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES('c','C','http://daemon',NULL,1,1); INSERT INTO agents VALUES('a','c','A','',NULL,'claude','',NULL,1,1);`,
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
        cleanup,
      },
      statusProjector: { acknowledgedStatus: vi.fn(() => undefined) },
    },
  } as unknown as HandlerCtx
  let relayAborted = false
  const relay = vi.fn(
    async (
      _deps,
      sessionId: string,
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
        .get(sessionId) as { taskId: string; description: string }
      db.prepare(
        "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,'comment','a','agent',?,2,?)",
      ).run(
        task.taskId,
        task.taskId,
        JSON.stringify({ content: selfTestNonce(task.description) }),
      )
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
  await expect(runAgentSelfTest(ctx, 'a', 30, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(relayAborted).toBe(true)
  expect(
    db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(SYSTEM_TEST_REPO_ID),
  ).toEqual({ count: 1 })
  expect(db.prepare('SELECT count(*) count FROM agentSelfTestLocks').get()).toEqual({ count: 1 })
})

it.each([
  'subscription-error',
  'early-eof',
  'reader-error',
] as const)('fails closed and drains relay %s without cleanup replay', async (failure) => {
  const root = mkdtempSync(join(tmpdir(), `agent-self-test-relay-${failure}-`)),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES('c','C','http://daemon',NULL,1,1); INSERT INTO agents VALUES('a','c','A','',NULL,'claude','',NULL,1,1);`,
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
        cleanup,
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
  await expect(runAgentSelfTest(ctx, 'a', 100, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
  if (failure === 'subscription-error') expect(eventsAvailable).not.toHaveBeenCalled()
  expect(
    db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(SYSTEM_TEST_REPO_ID),
  ).toEqual({ count: 0 })
  expect(db.prepare('SELECT count(*) count FROM agentSelfTestLocks').get()).toEqual({ count: 0 })
})

it('does not retry a timed out cleanup mutation and preserves unknown state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-cleanup-timeout-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES('c','C','http://daemon',NULL,1,1); INSERT INTO agents VALUES('a','c','A','',NULL,'claude','',NULL,1,1);`,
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
        cleanup,
      },
      statusProjector: { acknowledgedStatus: vi.fn(() => undefined) },
    },
  } as unknown as HandlerCtx
  const relay = vi.fn(async () => undefined)
  await expect(runAgentSelfTest(ctx, 'a', 100, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(
    db.prepare('SELECT count(*) count FROM tasks WHERE repoId=?').get(SYSTEM_TEST_REPO_ID),
  ).toEqual({ count: 1 })
  expect(db.prepare('SELECT count(*) count FROM agentSelfTestLocks').get()).toEqual({ count: 1 })
})
