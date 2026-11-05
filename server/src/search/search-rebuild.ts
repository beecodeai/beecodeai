import { and, asc, eq, gt, inArray, isNull, lte, ne, sql } from 'drizzle-orm'
import { attachmentFilePath } from '../attachment-ref.js'
import type { ServerOrm } from '../db/database.js'
import { attachments, searchRebuilds, taskEvents, tasks, teams } from '../db/schema.js'
import { taskRepoNotDeleted } from '../task-visibility.js'
import { isIndexableAttachment, readAttachmentText } from './attachment-text.js'
import { buildIndexName } from './index-name.js'
import { MeilisearchError } from './meilisearch-client.js'
import {
  attachmentSearchDocument,
  eventSearchDocument,
  type SearchDocument,
  taskSearchDocument,
} from './search-documents.js'
import { SEARCH_EVENT_LIMIT } from './search-outbox.js'
import type { SearchIndexClient } from './search-service.js'

export async function runSearchRebuild(
  db: ServerOrm,
  client: SearchIndexClient,
  operation: typeof searchRebuilds.$inferSelect,
  attachmentDir: string,
  now: () => number,
  limits: RebuildBatchLimits = DEFAULT_REBUILD_BATCH_LIMITS,
): Promise<void> {
  // 全程绑定**该次操作自己**的索引名（而不是当前配置）：队列里排队中的旧操作不能被
  // 换名后的新配置改道，否则会把旧索引的构建打到新索引上。
  const activeIndex = operation.indexName
  const buildIndex = buildIndexName(activeIndex, operation.id)
  let phase: 'bulk' | 'switch' = 'bulk'
  try {
    const historicalOperations = await db
      .select({ id: searchRebuilds.id, indexName: searchRebuilds.indexName })
      .from(searchRebuilds)
      .where(ne(searchRebuilds.id, operation.id))
    for (const historical of historicalOperations) {
      // 按各历史操作行"当时"的索引名清理，换配置后旧名下的构建索引也能被清掉。
      const historicalIndex = historical.indexName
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
    const visibleTask = and(
      eq(teams.isSystem, false),
      isNull(teams.deletedAt),
      taskRepoNotDeleted(db),
    )
    const [boundary] = await db
      .select({ maxTaskId: sql<number>`coalesce(max(${tasks.id}), 0)::integer` })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(visibleTask)
    const maxTaskId = boundary?.maxTaskId ?? 0
    const [total] = await db
      .select({ count: sql<number>`count(*)::integer` })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(and(visibleTask, lte(tasks.id, maxTaskId)))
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
    while (cursor < maxTaskId) {
      const taskRows = await db
        .select({
          id: tasks.id,
          teamId: tasks.teamId,
          repoId: tasks.repoId,
          title: tasks.title,
          description: tasks.description,
          createdAt: tasks.createdAt,
        })
        .from(tasks)
        .innerJoin(teams, eq(teams.id, tasks.teamId))
        .where(and(visibleTask, gt(tasks.id, cursor), lte(tasks.id, maxTaskId)))
        .orderBy(asc(tasks.id))
        .limit(100)
      if (taskRows.length === 0) break
      const taskIds = taskRows.map((task) => task.id)
      const eventRows = await db.execute<{
        id: number
        taskId: number
        repoId: number
        title: string
        content: string
        createdAt: number
      }>(sql`
        SELECT ranked.id, ranked."taskId", ranked.title, ranked.content, ranked."createdAt"
        FROM (
          SELECT
            ${taskEvents.id} AS id,
            ${taskEvents.taskId} AS "taskId",
            ${tasks.repoId} AS "repoId",
            ${tasks.title} AS title,
            ${taskEvents.content} AS content,
            ${taskEvents.createdAt} AS "createdAt",
            row_number() OVER (
              PARTITION BY ${taskEvents.taskId}
              ORDER BY ${taskEvents.id}
            ) AS ordinal
          FROM ${taskEvents}
          INNER JOIN ${tasks} ON ${tasks.id} = ${taskEvents.taskId}
          WHERE ${inArray(taskEvents.taskId, taskIds)}
        ) AS ranked
        WHERE ranked.ordinal <= ${SEARCH_EVENT_LIMIT}
          AND length(trim(ranked.content)) > 0
        ORDER BY ranked."taskId", ranked.id
      `)
      const teamByTask = new Map(taskRows.map((task) => [task.id, task.teamId]))
      const repoByTask = new Map(taskRows.map((task) => [task.id, task.repoId]))
      const titleByTask = new Map(taskRows.map((task) => [task.id, task.title]))
      const attachmentRows = await db
        .select({
          id: attachments.id,
          taskId: attachments.taskId,
          filename: attachments.filename,
          extension: attachments.extension,
          createdAt: attachments.createdAt,
        })
        .from(attachments)
        .where(inArray(attachments.taskId, taskIds))
      const attachmentDocuments: SearchDocument[] = []
      for (const attachment of attachmentRows) {
        if (attachment.taskId === null || !isIndexableAttachment(attachment.filename)) continue
        const teamId = teamByTask.get(attachment.taskId)
        const repoId = repoByTask.get(attachment.taskId)
        if (teamId === undefined || repoId === undefined) continue
        const content = await readAttachmentText(
          attachment.filename,
          attachmentFilePath(attachmentDir, attachment),
          attachment.id,
        )
        if (!content) continue
        attachmentDocuments.push(
          attachmentSearchDocument({
            id: attachment.id,
            taskId: attachment.taskId,
            teamId,
            repoId,
            title: titleByTask.get(attachment.taskId) ?? '',
            createdAt: attachment.createdAt,
            content,
          }),
        )
      }
      const documents: SearchDocument[] = [
        // 任务文档 = 标题 + 描述（描述为空时不带 content）。
        ...taskRows.map((task) => taskSearchDocument(task)),
        ...eventRows.rows.flatMap((event) => {
          const teamId = teamByTask.get(event.taskId)
          const repoId = repoByTask.get(event.taskId)
          if (teamId === undefined || repoId === undefined) return []
          const document = eventSearchDocument({
            ...event,
            teamId,
            repoId,
            createdAt: Number(event.createdAt),
          })
          return document ? [document] : []
        }),
        ...attachmentDocuments,
      ]
      await indexRebuildDocuments(
        client,
        buildIndex,
        chunkSearchDocuments(documents, limits.maxBytes, limits.maxDocuments),
      )
      cursor = taskRows.at(-1)?.id ?? maxTaskId
      processedTasks += taskRows.length
      indexedDocuments += documents.length
      await db
        .update(searchRebuilds)
        .set({ processedTasks, updatedAt: now() })
        .where(eq(searchRebuilds.id, operation.id))
    }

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

export type RebuildBatchLimits = { maxBytes: number; maxDocuments: number }

/** 与历史行为一致的默认批次；Meilisearch 预算未知或较小时使用。 */
export const DEFAULT_REBUILD_BATCH_LIMITS: RebuildBatchLimits = {
  maxBytes: 16 * 1024 * 1024,
  maxDocuments: 1_000,
}

/**
 * 重建批次随 Meilisearch 容器内存预算放大：每提交一批会重写约 22% 的当前索引，
 * 总写入与批次数成正比，批次越大写放大越小。
 *
 * 上限不是内存算出来的，而是 Meilisearch 请求体上限（默认 100000000 B）留余量：
 * 64 MiB 占 67%，余量留给 JSON 转义与估算误差。2 GiB 及以下实测两档批次都 OOM
 * （由索引规模决定），3.25 GiB 虽通过但匿名内存接近上限，所以门槛取 4 GiB。
 */
export function resolveRebuildBatchLimits(memoryMb: number | undefined): RebuildBatchLimits {
  if (memoryMb === undefined || !Number.isFinite(memoryMb) || memoryMb < 4096)
    return DEFAULT_REBUILD_BATCH_LIMITS
  return { maxBytes: 64 * 1024 * 1024, maxDocuments: 4_096 }
}

/**
 * 同时在途的重建批次数。Meilisearch 会把连续的同索引任务合并成一个 batch；一次入队全部批次
 * 会让单个 batch 覆盖全部文档，单批文档负载随总量放大（实测 9.3 万文档峰值 3.3 GiB，1 GiB 容器 OOM）。
 * 限制在途批次让单批文档负载有上界；索引侧的内存主要由索引线程数与索引规模决定。
 */
const MAX_REBUILD_INFLIGHT_TASKS = 2

/** 逐批入队并按上限等待，避免 Meilisearch 把全部重建批次合并成一个超大 batch。 */
export async function indexRebuildDocuments(
  client: Pick<SearchIndexClient, 'enqueueDocuments' | 'waitTasks'>,
  buildIndex: string,
  chunks: SearchDocument[][],
  maxInFlight = MAX_REBUILD_INFLIGHT_TASKS,
): Promise<void> {
  const inFlight: number[] = []
  for (const chunk of chunks) {
    inFlight.push(await client.enqueueDocuments(buildIndex, chunk))
    if (inFlight.length >= maxInFlight) {
      const oldest = inFlight.shift()
      if (oldest !== undefined) await client.waitTasks([oldest])
    }
  }
  if (inFlight.length > 0) await client.waitTasks(inFlight)
}

/**
 * 重建写入分批：同时受文档数与内容字节约束，避免 1000 个大附件文档超过 Meilisearch
 * 默认的 100 MB 请求体上限。单条文档超过上限时仍单独成批（由附件 256 KiB 上限兜住）。
 */
export function chunkSearchDocuments(
  documents: SearchDocument[],
  maxBytes = DEFAULT_REBUILD_BATCH_LIMITS.maxBytes,
  maxDocuments = DEFAULT_REBUILD_BATCH_LIMITS.maxDocuments,
): SearchDocument[][] {
  const chunks: SearchDocument[][] = []
  let current: SearchDocument[] = []
  let bytes = 0
  for (const document of documents) {
    const size = documentBytes(document)
    if (current.length > 0 && (current.length >= maxDocuments || bytes + size > maxBytes)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(document)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function documentBytes(document: SearchDocument): number {
  // 任务文档没有 content；其余文档都有 title。256 字节覆盖 id/kind/任务与仓库字段及 JSON 结构开销。
  const content = 'content' in document ? document.content : ''
  return Buffer.byteLength(document.title) + Buffer.byteLength(content) + 256
}

function rebuildErrorCode(error: unknown): string {
  return error instanceof MeilisearchError ? error.code : 'unknown_error'
}
