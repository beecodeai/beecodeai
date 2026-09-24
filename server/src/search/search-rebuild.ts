import { and, asc, eq, gt, inArray, lte, ne, sql } from 'drizzle-orm'
import type { ServerOrm } from '../db/database.js'
import { repos, searchRebuilds, taskEvents, tasks } from '../db/schema.js'
import { buildIndexName, LEGACY_INDEX_NAME } from './index-name.js'
import { MeilisearchError } from './meilisearch-client.js'
import { eventSearchDocument, type SearchDocument, taskSearchDocument } from './search-documents.js'
import type { SearchIndexClient } from './search-service.js'

export async function runSearchRebuild(
  db: ServerOrm,
  client: SearchIndexClient,
  operation: typeof searchRebuilds.$inferSelect,
  now: () => number,
): Promise<void> {
  // 全程绑定**该次操作自己**的索引名（而不是当前配置）：队列里排队中的旧操作不能被
  // 换名后的新配置改道，否则会把旧索引的构建打到新索引上。
  const activeIndex = operation.indexName ?? LEGACY_INDEX_NAME
  const buildIndex = buildIndexName(activeIndex, operation.id)
  let phase: 'bulk' | 'switch' = 'bulk'
  try {
    const historicalOperations = await db
      .select({ id: searchRebuilds.id, indexName: searchRebuilds.indexName })
      .from(searchRebuilds)
      .where(ne(searchRebuilds.id, operation.id))
    for (const historical of historicalOperations) {
      // 按各历史操作行"当时"的索引名清理，换配置后旧名下的构建索引也能被清掉。
      const historicalIndex = historical.indexName ?? LEGACY_INDEX_NAME
      const staleIndex = buildIndexName(historicalIndex, historical.id)
      try {
        if (await client.indexExists(staleIndex)) await client.deleteIndex(staleIndex)
      } catch {
        console.error('[search] stale index cleanup failed', {
          operationId: historical.id,
          code: 'index_cleanup_failed',
        })
      }
    }
    await db
      .update(searchRebuilds)
      .set({ status: 'running', phase: 'bulk', startedAt: now(), updatedAt: now() })
      .where(eq(searchRebuilds.id, operation.id))
    const [boundary] = await db
      .select({ maxTaskId: sql<number>`coalesce(max(${tasks.id}), 0)::integer` })
      .from(tasks)
      .innerJoin(repos, eq(repos.id, tasks.repoId))
      .where(ne(repos.repoType, 'systemTest'))
    const maxTaskId = boundary?.maxTaskId ?? 0
    const [total] = await db
      .select({ count: sql<number>`count(*)::integer` })
      .from(tasks)
      .innerJoin(repos, eq(repos.id, tasks.repoId))
      .where(and(ne(repos.repoType, 'systemTest'), lte(tasks.id, maxTaskId)))
    await db
      .update(searchRebuilds)
      .set({ totalTasks: total?.count ?? 0, updatedAt: now() })
      .where(eq(searchRebuilds.id, operation.id))

    if (await client.indexExists(buildIndex)) await client.deleteIndex(buildIndex)
    await client.createIndex(buildIndex)
    await client.updateSettings(buildIndex)

    let cursor = 0
    let processedTasks = 0
    let indexedDocuments = 0
    const indexingTaskUids: number[] = []
    while (cursor < maxTaskId) {
      const taskRows = await db
        .select({
          id: tasks.id,
          repoId: tasks.repoId,
          title: tasks.title,
          description: tasks.description,
          createdAt: tasks.createdAt,
        })
        .from(tasks)
        .innerJoin(repos, eq(repos.id, tasks.repoId))
        .where(
          and(gt(tasks.id, cursor), lte(tasks.id, maxTaskId), ne(repos.repoType, 'systemTest')),
        )
        .orderBy(asc(tasks.id))
        .limit(100)
      if (taskRows.length === 0) break
      const taskIds = taskRows.map((task) => task.id)
      const eventRows = await db.execute<{
        id: number
        taskId: number
        content: string
        createdAt: number
        type: string
      }>(sql`
        SELECT ranked.id, ranked."taskId", ranked.content, ranked."createdAt", ranked.type
        FROM (
          SELECT
            ${taskEvents.id} AS id,
            ${taskEvents.taskId} AS "taskId",
            ${taskEvents.content} AS content,
            ${taskEvents.createdAt} AS "createdAt",
            ${taskEvents.type} AS type,
            row_number() OVER (
              PARTITION BY ${taskEvents.taskId}
              ORDER BY ${taskEvents.id}
            ) AS ordinal
          FROM ${taskEvents}
          WHERE ${inArray(taskEvents.taskId, taskIds)}
        ) AS ranked
        WHERE ranked.ordinal <= 1000
          AND length(trim(ranked.content)) > 0
        ORDER BY ranked."taskId", ranked.id
      `)
      const repoByTask = new Map(taskRows.map((task) => [task.id, task.repoId]))
      const documents: SearchDocument[] = [
        ...taskRows.map(taskSearchDocument),
        ...eventRows.rows.flatMap((event) => {
          const repoId = repoByTask.get(event.taskId)
          if (repoId === undefined) return []
          const document = eventSearchDocument({
            ...event,
            repoId,
            createdAt: Number(event.createdAt),
            type: String(event.type),
          })
          return document ? [document] : []
        }),
      ]
      for (let offset = 0; offset < documents.length; offset += 1_000)
        indexingTaskUids.push(
          await client.enqueueDocuments(buildIndex, documents.slice(offset, offset + 1_000)),
        )
      cursor = taskRows.at(-1)?.id ?? maxTaskId
      processedTasks += taskRows.length
      indexedDocuments += documents.length
      await db
        .update(searchRebuilds)
        .set({ processedTasks, updatedAt: now() })
        .where(eq(searchRebuilds.id, operation.id))
    }

    await client.waitTasks(indexingTaskUids)
    await db
      .update(searchRebuilds)
      .set({ indexedDocuments, updatedAt: now() })
      .where(eq(searchRebuilds.id, operation.id))

    phase = 'switch'
    await db
      .update(searchRebuilds)
      .set({ phase: 'switch', updatedAt: now() })
      .where(eq(searchRebuilds.id, operation.id))
    if (!(await client.indexExists(activeIndex))) {
      await client.createIndex(activeIndex)
      await client.updateSettings(activeIndex)
    }
    await client.swapIndexes(activeIndex, buildIndex)
    await db
      .update(searchRebuilds)
      .set({ status: 'succeeded', finishedAt: now(), updatedAt: now() })
      .where(eq(searchRebuilds.id, operation.id))
    try {
      await client.deleteIndex(buildIndex)
    } catch {
      console.error('[search] old index cleanup failed', {
        operationId: operation.id,
        code: 'index_cleanup_failed',
      })
    }
  } catch (error) {
    const code = rebuildErrorCode(error)
    console.error('[search] rebuild failed', { operationId: operation.id, phase, code })
    try {
      if (await client.indexExists(buildIndex)) await client.deleteIndex(buildIndex)
    } catch {
      console.error('[search] failed build cleanup failed', {
        operationId: operation.id,
        code: 'index_cleanup_failed',
      })
    }
    await db
      .update(searchRebuilds)
      .set({
        status: 'failed',
        finishedAt: now(),
        updatedAt: now(),
        lastError: code,
      })
      .where(eq(searchRebuilds.id, operation.id))
  }
}

function rebuildErrorCode(error: unknown): string {
  return error instanceof MeilisearchError ? error.code : 'unknown_error'
}
