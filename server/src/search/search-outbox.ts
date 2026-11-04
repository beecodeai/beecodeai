import { asc, eq, sql } from 'drizzle-orm'
import { attachments, searchOutbox, taskEvents } from '../db/schema.js'
import type { TaskTransaction } from '../task-events.js'
import { isIndexableAttachment } from './attachment-text.js'

export type SearchSourceKind = 'task' | 'event' | 'attachment'

/** 每个任务最多索引的事件条数：重建、增量入队、改名重刷共用同一口径。 */
export const SEARCH_EVENT_LIMIT = 1000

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
      OFFSET ${SEARCH_EVENT_LIMIT - 1} LIMIT 1
    ) AS "shouldIndex"
  `)
  return result.rows[0]?.shouldIndex === true
}
/**
 * 标题变更后要重刷的内容来源：该任务「已索引窗口」内的事件（前 1000 条，与
 * `isEventWithinSearchLimit` / 重建的 `row_number() <= 1000` 同口径）+ 该任务的全部附件。
 *
 * 标题写进了每条内容文档，改名后不重刷就会继续搜到旧标题。这里**不能**直接全量取事件：
 * 否则改名会把原本不索引的事件补进来，1000 条上限失效。
 */
export async function taskContentSearchSources(
  tx: TaskTransaction,
  taskId: number,
): Promise<Array<{ kind: SearchSourceKind; sourceId: number }>> {
  const eventRows = await tx
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(asc(taskEvents.id))
    .limit(SEARCH_EVENT_LIMIT)
  // 只入队会被索引的 Markdown 附件：非 Markdown 会被 worker 丢弃，入队只会白跑 outbox 行与 tick。
  const attachmentRows = await tx
    .select({ id: attachments.id, filename: attachments.filename })
    .from(attachments)
    .where(eq(attachments.taskId, taskId))
  return [
    ...eventRows.map((row) => ({ kind: 'event' as const, sourceId: row.id })),
    ...attachmentRows
      .filter((row) => isIndexableAttachment(row.filename))
      .map((row) => ({ kind: 'attachment' as const, sourceId: row.id })),
  ]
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
