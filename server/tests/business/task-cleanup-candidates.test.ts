import { afterEach, beforeEach, expect, it } from 'vitest'
import type { HandlerCtx } from '../../src/rpc.js'
import { cleanupCandidatesHandler } from '../../src/task-cleanup-routes.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase

beforeEach(async () => {
  target = await openTestDatabase('task_cleanup_candidates')
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'R','git','https://github.com/x/y.git',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","closedAt","relatedIds","createdAt","updatedAt") VALUES
       (1,1,'old-closed','closed',1000,'[]'::jsonb,1,1),
       (2,1,'recent-closed','closed',$1::bigint,'[]'::jsonb,1,1),
       (3,1,'still-open','open',NULL,'[]'::jsonb,1,1)`,
    [Date.now()],
  )
})

afterEach(async () => {
  await target.cleanup()
})

function ctx(ttlSeconds: number, computerPrincipal = true): HandlerCtx {
  return {
    requestId: 'r',
    deps: { db: target.database, taskCleanupTtlSeconds: ttlSeconds },
    ...(computerPrincipal ? { computerPrincipal: { computerId: 1, ownerIsReadOnly: false } } : {}),
  } as unknown as HandlerCtx
}

async function call(taskIds: number[], ttlSeconds = 1, computerPrincipal = true) {
  return cleanupCandidatesHandler(ctx(ttlSeconds, computerPrincipal), { taskIds }) as Promise<{
    cleanableTaskIds: number[]
  }>
}

it('returns only closed Tasks older than the TTL', async () => {
  await expect(call([1, 2, 3])).resolves.toEqual({ cleanableTaskIds: [1] })
  // Task 2 刚关闭（在 TTL 内），Task 3 仍 open：都不应返回。
  await expect(call([2, 3], 3 * 24 * 60 * 60)).resolves.toEqual({ cleanableTaskIds: [] })
})

it('treats TTL<=0 as disabled and always returns an empty set', async () => {
  await expect(call([1, 2, 3], 0)).resolves.toEqual({ cleanableTaskIds: [] })
  await expect(call([1], -5)).resolves.toEqual({ cleanableTaskIds: [] })
})

it('ignores Task ids that do not exist and de-duplicates input', async () => {
  await expect(call([1, 1, 99999])).resolves.toEqual({ cleanableTaskIds: [1] })
})

it('rejects a request without a Computer principal', async () => {
  await expect(call([1], 1, false)).rejects.toMatchObject({ code: 'CredentialMissing' })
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
