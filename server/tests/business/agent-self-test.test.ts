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
  let phase = 0
  const daemonClient = {
    ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
    eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
    messages: vi.fn(async (_e: string, sessionId: string) => {
      const task = db.prepare('SELECT taskId FROM sessions WHERE id=?').get(sessionId) as {
        taskId: string
      }
      if (phase++ === 0)
        db.prepare(
          "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,'comment','a','agent',NULL,2,?)",
        ).run(
          task.taskId,
          JSON.stringify({
            content:
              'nonce ' +
              String(
                db.prepare('SELECT description FROM tasks WHERE id=?').get(task.taskId)
                  ?.description,
              ),
          }),
        )
      return phase < 3
        ? {
            events: [{ type: 'turn-ended', data: { outcome: 'completed' } }],
            nextCursor: phase,
            hasMore: false,
          }
        : {
            events: [{ type: 'session-terminal', data: { reason: 'closed' } }],
            nextCursor: phase,
            hasMore: false,
          }
    }),
    stop: vi.fn(async () => ({ status: 'stopped' })),
    cleanup: vi.fn(async () => ({ status: 'cleaned' })),
  }
  const ctx = {
    requestId: 'r',
    deps: { db: database, daemonClient, statusProjector: { refresh: vi.fn(async () => 'ended') } },
  } as unknown as HandlerCtx
  const result = await runAgentSelfTest(ctx, 'a', 2_000)
  expect(result.ok).toBe(true)
  expect(daemonClient.stop).toHaveBeenCalledTimes(1)
  expect(daemonClient.cleanup).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT 1 FROM tasks WHERE id=?').get(result.taskId)).toBeUndefined()
  expect(db.prepare('SELECT repoType FROM repos WHERE id=?').get(SYSTEM_TEST_REPO_ID)).toEqual({
    repoType: 'systemTest',
  })
})
