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
  const daemonClient = {
    ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
    eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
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
      _requestId,
      controller: AbortController,
      sendFrame: (value: unknown) => Promise<void>,
    ) => {
      const task = db
        .prepare(
          'SELECT taskId,description FROM sessions JOIN tasks ON tasks.id=sessions.taskId WHERE sessions.id=?',
        )
        .get(sessionId) as { taskId: string; description: string }
      db.prepare(
        "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,'comment','a','agent',NULL,2,?)",
      ).run(task.taskId, JSON.stringify({ content: task.description.split('nonce：')[1] }))
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'turn-ended',
          sessionId,
          seq: 1,
          fact: { type: 'turn-ended', outcome: 'completed' },
        },
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 150))
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'session-terminal',
          sessionId,
          seq: 2,
          fact: { type: 'session-terminal', reason: 'closed' },
        },
      })
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(), { once: true }),
      )
    },
  )
  const result = await runAgentSelfTest(ctx, 'a', 2_000, relay)
  expect(result.ok).toBe(true)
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
      _requestId,
      controller: AbortController,
      sendFrame: (value: unknown) => Promise<void>,
    ) => {
      const task = db
        .prepare(
          'SELECT taskId,description FROM sessions JOIN tasks ON tasks.id=sessions.taskId WHERE sessions.id=?',
        )
        .get(sessionId) as { taskId: string; description: string }
      db.prepare(
        "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,'comment','a','agent',NULL,2,?)",
      ).run(task.taskId, JSON.stringify({ content: task.description.split('nonce：')[1] }))
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'turn-ended',
          sessionId,
          seq: 1,
          fact: { type: 'turn-ended', outcome: 'completed' },
        },
      })
      await sendFrame({
        type: 'session-event',
        event: {
          type: 'session-terminal',
          sessionId,
          seq: 2,
          fact: { type: 'session-terminal', reason: 'closed' },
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

it('fails closed and drains a relay reader error without cleanup replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-self-test-relay-error-')),
    database = openDatabase(join(root, 'db.sqlite')),
    db = database.sqlite
  cleanups.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    `INSERT INTO computers VALUES('c','C','http://daemon',NULL,1,1); INSERT INTO agents VALUES('a','c','A','',NULL,'claude','',NULL,1,1);`,
  )
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }))
  const ctx = {
    requestId: 'r',
    deps: {
      db: database,
      daemonClient: {
        ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
        eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
        cleanup,
      },
      statusProjector: { acknowledgedStatus: vi.fn(() => undefined) },
    },
  } as unknown as HandlerCtx
  const relay = vi.fn(async () => {
    throw new Error('invalid SSE sequence')
  })
  await expect(runAgentSelfTest(ctx, 'a', 100, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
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
