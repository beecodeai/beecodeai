import { eq } from 'drizzle-orm'
import type { AttachmentLocation } from './attachment-ref.js'
import { attachments } from './db/schema.js'
import { RpcError } from './errors.js'
import type { RepoPermissionDb } from './repo-visibility.js'

export type AttachmentRow = typeof attachments.$inferSelect

export async function loadAttachmentById(
  db: RepoPermissionDb,
  id: number,
): Promise<AttachmentRow | undefined> {
  const [row] = await db.select().from(attachments).where(eq(attachments.id, id)).limit(1)
  return row
}

/** 引用与附件行的一致性结论；查行留在调用点（各自的锁需求不同）。 */
export type AttachmentRefProblem =
  | { kind: 'missing' }
  | { kind: 'extension'; actual: string }
  | null

/**
 * 附件 ref 与行元数据一致性判定（不查库）：缺失 / 扩展名不符 / 正常。
 * 调用方各自映射错误码与文案；这里只给结论。
 */
export function attachmentRefProblem(
  row: AttachmentLocation | undefined,
  request: AttachmentLocation,
): AttachmentRefProblem {
  if (!row) return { kind: 'missing' }
  if (row.extension !== request.extension) return { kind: 'extension', actual: row.extension }
  return null
}

/**
 * 附件 ref 与行元数据一致性：id 已用于查行，这里只校验扩展名。
 * 不符统一抛 409（与 WorkfileReferenceMismatch 同构），不再按 404 "不泄露" 掩盖。
 */
export function assertAttachmentRefMatches(
  row: AttachmentLocation,
  request: { ref: string } & AttachmentLocation,
): void {
  const problem = attachmentRefProblem(row, request)
  if (problem?.kind !== 'extension') return
  throw new RpcError('AttachmentReferenceMismatch', '附件引用与元数据不一致', {
    attachmentRef: request.ref,
    extension: { requested: request.extension, actual: problem.actual },
  })
}
