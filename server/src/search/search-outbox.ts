import { sql } from 'drizzle-orm'
import { searchOutbox, taskEvents } from '../db/schema.js'
import type { TaskTransaction } from '../task-events.js'

export type SearchSourceKind = 'task' | 'event' | 'attachment'

export async function enqueueSearchRefresh(
  tx: TaskTransaction,
  kind: SearchSourceKind,
  sourceId: number,
  at: number,
): Promise<void> {
  await tx.insert(searchOutbox).values({
    kind,
    sourceId,
    availableAt: at,
    createdAt: at,
  })
}

export async function enqueueSearchRefreshes(
  tx: TaskTransaction,
  sources: Array<{ kind: SearchSourceKind; sourceId: number }>,
  at: number,
): Promise<void> {
  if (sources.length === 0) return
  await tx.insert(searchOutbox).values(
    sources.map((source) => ({
      ...source,
      availableAt: at,
      createdAt: at,
    })),
  )
}

export async function isEventWithinSearchLimit(
  tx: TaskTransaction,
  taskId: number,
  eventId: number,
): Promise<boolean> {
  const result = await tx.execute<{ shouldIndex: boolean }>(sql`
    SELECT NOT EXISTS (
      SELECT 1
      FROM ${taskEvents}
      WHERE ${taskEvents.taskId} = ${taskId}
        AND ${taskEvents.id} < ${eventId}
      OFFSET 999 LIMIT 1
    ) AS "shouldIndex"
  `)
  return result.rows[0]?.shouldIndex === true
}
/**
 * 代码库改归属后，把该库全部 task/event/attachment 重新入队，保证搜索文档的 teamId 跟上。
 * 一条 INSERT...SELECT 完成，避免逐行加载；空内容事件/不可索引附件由 worker 现有过滤丢弃。
 */
export async function enqueueRepoSearchRefresh(
  tx: TaskTransaction,
  repoId: number,
  at: number,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO "searchOutbox" ("kind","sourceId","availableAt","createdAt")
    SELECT 'task', t."id", ${at}::bigint, ${at}::bigint
    FROM "tasks" t WHERE t."repoId" = ${repoId}
    UNION ALL
    SELECT 'event', e."id", ${at}::bigint, ${at}::bigint
    FROM "taskEvents" e JOIN "tasks" t ON t."id" = e."taskId"
    WHERE t."repoId" = ${repoId} AND length(trim(coalesce(e."content", ''))) > 0
    UNION ALL
    SELECT 'attachment', a."id", ${at}::bigint, ${at}::bigint
    FROM "attachments" a JOIN "tasks" t ON t."id" = a."taskId"
    WHERE t."repoId" = ${repoId} AND a."taskId" IS NOT NULL
  `)
}
