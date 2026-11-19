import { inArray, sql } from 'drizzle-orm'
import { attachments } from './db/schema.js'
import { isIndexableAttachment } from './search/attachment-text.js'
import { enqueueSearchRefreshes } from './search/search-outbox.js'
import type { TaskTransaction } from './task-events.js'

/**
 * 把本次请求引用的附件认领给任务：只填空 taskId，不动已被别的任务认领的。
 *
 * 刚认领的可索引附件同步排搜索；幂等重试也走这里，避免"第二次请求的附件变成孤儿"。
 */
export async function claimAttachments(
  tx: TaskTransaction,
  attachmentIds: readonly number[],
  taskId: number,
  at: number,
): Promise<void> {
  if (attachmentIds.length === 0) return
  const rows = await tx
    .select({ id: attachments.id, filename: attachments.filename, taskId: attachments.taskId })
    .from(attachments)
    .where(inArray(attachments.id, [...attachmentIds]))
  await tx
    .update(attachments)
    .set({ taskId: sql`COALESCE(${attachments.taskId}, ${taskId})` })
    .where(inArray(attachments.id, [...attachmentIds]))
  const newlyClaimed = rows
    .filter((row) => row.taskId === null && isIndexableAttachment(String(row.filename)))
    .map((row) => ({ kind: 'attachment' as const, sourceId: Number(row.id) }))
  if (newlyClaimed.length > 0) await enqueueSearchRefreshes(tx, newlyClaimed, at)
}
