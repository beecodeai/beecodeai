import { and, asc, eq, isNotNull, isNull, lte, not, sql } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { giteaSyncOutbox, repos } from './db/schema.js'

export type GiteaSyncTargetKind = 'user' | 'computer' | 'team' | 'repo'

type Db = Pick<ServerOrm, 'insert' | 'update' | 'delete' | 'select'>

export const GITEA_SYNC_POLL_MS = 10_000
export const GITEA_SYNC_MAX_BACKOFF_MS = 300_000

/** 5s → 10s → 20s → 40s → 80s → 160s → 300s；attempts 是本次失败前的次数。 */
export function giteaSyncBackoffMs(attempts: number): number {
  return Math.min(GITEA_SYNC_MAX_BACKOFF_MS, 5_000 * 2 ** Math.max(0, Math.min(attempts, 6)))
}

export type GiteaSyncOutboxRow = typeof giteaSyncOutbox.$inferSelect

/**
 * 产品动作登记：清空 lastError / attempts，立即到期。
 * 同步失败登记也走这里，但传 lastError，让失败立刻出现在 syncStatus。
 */
export async function enqueueGiteaSync(
  db: Db,
  targetKind: GiteaSyncTargetKind,
  targetId: number,
  options: { lastError?: string | null; availableAt?: number } = {},
): Promise<number> {
  const at = Date.now()
  const availableAt = options.availableAt ?? at
  const lastError = options.lastError ?? null
  const [row] = await db
    .insert(giteaSyncOutbox)
    .values({
      targetKind,
      targetId,
      revision: 1,
      attempts: 0,
      availableAt,
      lastError,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoUpdate({
      target: [giteaSyncOutbox.targetKind, giteaSyncOutbox.targetId],
      set: {
        revision: sql`${giteaSyncOutbox.revision} + 1`,
        attempts: 0,
        availableAt,
        lastError,
        updatedAt: at,
      },
    })
    .returning({ revision: giteaSyncOutbox.revision })
  return Number(row?.revision ?? 0)
}

export async function readGiteaSyncRevision(
  db: Db,
  targetKind: GiteaSyncTargetKind,
  targetId: number,
): Promise<number | null> {
  const [row] = await db
    .select({ revision: giteaSyncOutbox.revision })
    .from(giteaSyncOutbox)
    .where(and(eq(giteaSyncOutbox.targetKind, targetKind), eq(giteaSyncOutbox.targetId, targetId)))
    .limit(1)
  return row ? Number(row.revision) : null
}

/** CAS 销账：只删自己读到的那一版；返回 false 表示执行期间有新登记。 */
export async function settleGiteaSync(
  db: Db,
  targetKind: GiteaSyncTargetKind,
  targetId: number,
  revision: number,
): Promise<boolean> {
  const deleted = await db
    .delete(giteaSyncOutbox)
    .where(
      and(
        eq(giteaSyncOutbox.targetKind, targetKind),
        eq(giteaSyncOutbox.targetId, targetId),
        eq(giteaSyncOutbox.revision, revision),
      ),
    )
    .returning({ id: giteaSyncOutbox.id })
  return deleted.length > 0
}

/** CAS 失败回写：attempts+1、退避、写 lastError；旧执行不能覆盖新工作。 */
export async function failGiteaSync(
  db: Db,
  targetKind: GiteaSyncTargetKind,
  targetId: number,
  revision: number,
  attempts: number,
  lastError: string,
  availableAt: number,
): Promise<boolean> {
  const updated = await db
    .update(giteaSyncOutbox)
    .set({
      attempts: attempts + 1,
      availableAt,
      lastError,
      updatedAt: Date.now(),
    })
    .where(
      and(
        eq(giteaSyncOutbox.targetKind, targetKind),
        eq(giteaSyncOutbox.targetId, targetId),
        eq(giteaSyncOutbox.revision, revision),
      ),
    )
    .returning({ id: giteaSyncOutbox.id })
  return updated.length > 0
}

/** 移除某个对象的工作（worker 取到 missing 时直接出队）。 */
export async function removeGiteaSync(
  db: Db,
  targetKind: GiteaSyncTargetKind,
  targetId: number,
): Promise<void> {
  await db
    .delete(giteaSyncOutbox)
    .where(and(eq(giteaSyncOutbox.targetKind, targetKind), eq(giteaSyncOutbox.targetId, targetId)))
}

/** 单实例串行 worker 的取任务：一次一条，按到期时间 + id 排序。 */
export async function claimNextGiteaSync(
  db: Db,
  now = Date.now(),
): Promise<GiteaSyncOutboxRow | null> {
  const [row] = await db
    .select()
    .from(giteaSyncOutbox)
    .where(lte(giteaSyncOutbox.availableAt, now))
    .orderBy(asc(giteaSyncOutbox.availableAt), asc(giteaSyncOutbox.id))
    .limit(1)
  return row ?? null
}

/** 可作为 repo 待办登记的活库：未删、builtin、且不是「映射过但 Gitea 已没有」。
 *  负责人变化与「全部同步」共用这一个条件，不各写一份。 */
export function syncableLiveRepoPredicate() {
  return not(and(isNotNull(repos.giteaRepoName), isNull(repos.gitUrl))!)
}

/** 负责人变化时批量登记该团队活库；与「全部同步」共用同一个排除条件。 */
export async function enqueueTeamRepoRows(db: Db, teamId: number): Promise<number[]> {
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .where(
      and(
        eq(repos.teamId, teamId),
        isNull(repos.deletedAt),
        eq(repos.repoType, 'builtin_gitea'),
        syncableLiveRepoPredicate(),
      ),
    )
  const ids: number[] = []
  for (const row of rows) {
    const id = Number(row.id)
    await enqueueGiteaSync(db, 'repo', id)
    ids.push(id)
  }
  return ids
}

/** 「全部同步」：全部未删除活库；同一个排除条件。 */
export async function enqueueAllLiveRepoRows(db: Db): Promise<number> {
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .where(
      and(
        isNull(repos.deletedAt),
        eq(repos.repoType, 'builtin_gitea'),
        syncableLiveRepoPredicate(),
      ),
    )
  for (const row of rows) await enqueueGiteaSync(db, 'repo', Number(row.id))
  return rows.length
}
