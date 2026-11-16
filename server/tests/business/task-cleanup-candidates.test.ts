import { afterEach, beforeEach, expect, it } from 'vitest'
import type { HandlerCtx } from '../../src/rpc.js'
import {
  cleanupCandidatesHandler,
  SESSION_STORE_RETENTION_SECONDS,
} from '../../src/task-cleanup-routes.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
let twoDaysAgo: number

beforeEach(async () => {
  target = await openTestDatabase('task_cleanup_candidates')
  twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'R','git','https://github.com/x/y.git',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","closedAt","relatedIds","createdAt","updatedAt") VALUES
       (1,1,'ancient-closed','closed',1000,'[]'::jsonb,1,1),
       (2,1,'recent-closed','closed',$1::bigint,'[]'::jsonb,1,1),
       (3,1,'still-open','open',NULL,'[]'::jsonb,1,1),
       (4,1,'two-days-closed','closed',$2::bigint,'[]'::jsonb,1,1)`,
    [Date.now(), twoDaysAgo],
  )
})

afterEach(async () => {
  await target.cleanup()
})

function ctx(
  ttlSeconds: number,
  sessionStoreRetentionSeconds = SESSION_STORE_RETENTION_SECONDS,
  computerPrincipal = true,
): HandlerCtx {
  return {
    requestId: 'r',
    deps: { db: target.database, taskCleanupTtlSeconds: ttlSeconds, sessionStoreRetentionSeconds },
    ...(computerPrincipal ? { computerPrincipal: { computerId: 1, ownerIsReadOnly: false } } : {}),
  } as unknown as HandlerCtx
}

async function call(
  taskIds: number[],
  ttlSeconds = 1,
  sessionStoreRetentionSeconds = SESSION_STORE_RETENTION_SECONDS,
  computerPrincipal = true,
) {
  return cleanupCandidatesHandler(
    ctx(ttlSeconds, sessionStoreRetentionSeconds, computerPrincipal),
    {
      taskIds,
    },
  ) as Promise<{ cleanableTaskIds: number[]; cleanableSessionStoreTaskIds: number[] }>
}

it('returns the work-directory and session-store sets with their own cutoffs', async () => {
  // Task 1 关闭于 1970（两个 cutoff 都过期）；Task 4 两天前关闭（工作目录可清，会话保留期内）；
  // Task 2 刚关闭，Task 3 仍 open：都不返回。
  await expect(call([1, 2, 3, 4])).resolves.toEqual({
    cleanableTaskIds: [1, 4],
    cleanableSessionStoreTaskIds: [1],
  })
})

it('keeps session stores until the fixed retention period', async () => {
  await expect(call([1, 4, 2], 1, 60)).resolves.toEqual({
    cleanableTaskIds: [1, 4],
    cleanableSessionStoreTaskIds: [1, 4],
  })
})

it('treats each zero/negative retention as disabled for its own set', async () => {
  await expect(call([1, 2, 3, 4], 0)).resolves.toEqual({
    cleanableTaskIds: [],
    cleanableSessionStoreTaskIds: [1],
  })
  await expect(call([1, 2, 3, 4], -5)).resolves.toEqual({
    cleanableTaskIds: [],
    cleanableSessionStoreTaskIds: [1],
  })
  await expect(call([1, 2, 3, 4], 1, 0)).resolves.toEqual({
    cleanableTaskIds: [1, 4],
    cleanableSessionStoreTaskIds: [],
  })
  await expect(call([1, 2, 3, 4], 0, 0)).resolves.toEqual({
    cleanableTaskIds: [],
    cleanableSessionStoreTaskIds: [],
  })
})

it('ignores Task ids that do not exist and de-duplicates input', async () => {
  await expect(call([1, 1, 99999])).resolves.toEqual({
    cleanableTaskIds: [1],
    cleanableSessionStoreTaskIds: [1],
  })
})

it('rejects a request without a Computer principal', async () => {
  await expect(call([1], 1, SESSION_STORE_RETENTION_SECONDS, false)).rejects.toMatchObject({
    code: 'CredentialMissing',
  })
})

it('rejects an empty or oversized batch', async () => {
  await expect(cleanupCandidatesHandler(ctx(1), { taskIds: [] })).rejects.toMatchObject({
    code: 'InvalidParams',
  })
  const tooMany = Array.from({ length: 501 }, (_, i) => i + 1)
  await expect(cleanupCandidatesHandler(ctx(1), { taskIds: tooMany })).rejects.toMatchObject({
    code: 'InvalidParams',
  })
})
