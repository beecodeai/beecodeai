import { readFile } from 'node:fs/promises'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { attachmentFilePath } from '../attachment-ref.js'
import { loadAttachmentById } from '../attachment-resolve.js'
import type { ServerOrm } from '../db/database.js'
import { memoryEntries } from '../db/schema.js'
import { extractMentions } from '../markdown-mentions.js'

type Tx = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
type MemoryDb = ServerOrm | Tx

/**
 * 附件 id -> 附件里出现的 memory id。附件内容不可变，按 id 永久缓存，避免同一份附件反复读盘/解析。
 * 读取失败或非 markdown 附件缓存空数组，同样不重复尝试。
 */
const attachmentMemoryIds = new Map<number, readonly number[]>()

export function resetAttachmentRecallCache(): void {
  attachmentMemoryIds.clear()
}

async function memoryIdsOfAttachment(
  db: MemoryDb,
  attachmentId: number,
  attachmentDir: string,
): Promise<readonly number[]> {
  const cached = attachmentMemoryIds.get(attachmentId)
  if (cached !== undefined) return cached
  let ids: readonly number[] = []
  try {
    const row = await loadAttachmentById(db, attachmentId)
    // 只解析 markdown 附件：引用型文档里的 mention://memory 才算召回。
    if (row && row.extension === 'md') {
      const text = await readFile(attachmentFilePath(attachmentDir, row), 'utf8')
      ids = extractMentions(text).memoryIds
    }
  } catch (error) {
    // 读盘失败不掩盖：附件正文缺失不应让评论失败，但要在服务端日志可见。
    console.error('[memory] failed to read attachment for recall', { attachmentId, error })
  }
  attachmentMemoryIds.set(attachmentId, ids)
  return ids
}

/**
 * 记录召回：正文里出现 mention://memory/<id> 即算「被引用」。
 * - 只排除来源任务（citingTaskId === memory.sourceTaskId），其余任何上下文都算；
 * - 引用 reinforce 时记到它的父 quote 上（引用的是这条记忆的强化）；
 * - 只写仍存在的 quote；firstRecalled* 只写一次，lastRecalled* 每次覆盖。
 */
export async function recordMemoryRecallIds(
  db: MemoryDb,
  input: { ids: readonly number[]; citingTaskId: number; now?: number | undefined },
): Promise<number> {
  const cited = [...new Set(input.ids)].filter((id) => Number.isSafeInteger(id) && id > 0)
  if (cited.length === 0) return 0
  const rows = await db
    .select({ id: memoryEntries.id, kind: memoryEntries.kind, parentId: memoryEntries.parentId })
    .from(memoryEntries)
    .where(and(inArray(memoryEntries.id, cited), isNull(memoryEntries.deletedAt)))
  const quoteIds = new Set<number>()
  for (const row of rows) {
    if (row.kind === 'quote') quoteIds.add(Number(row.id))
    else if (row.kind === 'reinforce' && row.parentId !== null) quoteIds.add(Number(row.parentId))
  }
  if (quoteIds.size === 0) return 0
  const now = input.now ?? Date.now()
  const updated = await db
    .update(memoryEntries)
    .set({
      firstRecalledAt: sql`COALESCE(${memoryEntries.firstRecalledAt}, ${now})`,
      firstRecalledTaskId: sql`COALESCE(${memoryEntries.firstRecalledTaskId}, ${input.citingTaskId})`,
      lastRecalledAt: now,
      lastRecalledTaskId: input.citingTaskId,
    })
    .where(
      and(
        eq(memoryEntries.kind, 'quote'),
        inArray(memoryEntries.id, [...quoteIds]),
        sql`${memoryEntries.sourceTaskId} <> ${input.citingTaskId}`,
      ),
    )
    .returning({ id: memoryEntries.id })
  return updated.length
}

export async function recordMemoryRecallFromContent(
  db: MemoryDb,
  input: { content: string; citingTaskId: number; now?: number | undefined },
): Promise<number> {
  return recordMemoryRecallIds(db, {
    ids: extractMentions(input.content).memoryIds,
    citingTaskId: input.citingTaskId,
    now: input.now,
  })
}

/** 评论引用的附件正文里出现的 mention://memory 也计入召回。 */
export async function recordMemoryRecallFromAttachments(
  db: MemoryDb,
  input: {
    attachmentIds: readonly number[]
    citingTaskId: number
    attachmentDir: string
    now?: number | undefined
  },
): Promise<number> {
  if (input.attachmentIds.length === 0) return 0
  const ids: number[] = []
  for (const attachmentId of input.attachmentIds)
    ids.push(...(await memoryIdsOfAttachment(db, attachmentId, input.attachmentDir)))
  if (ids.length === 0) return 0
  return recordMemoryRecallIds(db, {
    ids,
    citingTaskId: input.citingTaskId,
    now: input.now,
  })
}
