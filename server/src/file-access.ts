import { eq } from 'drizzle-orm'
import { assertAttachmentReadable } from './attachment-access.js'
import { attachmentLocationMatches, parseAttachmentRef } from './attachment-ref.js'
import { attachments, computers, workfiles } from './db/schema.js'
import { RpcError } from './errors.js'
import type { RepoPermissionDb, RepoReadActor } from './repo-visibility.js'
import { assertWorkfileReadable } from './workfile-access.js'
import { parseWorkfileRef, workfileLocationMatches } from './workfile-ref.js'

function attachmentNotFound(objectId: string): RpcError {
  return new RpcError('ObjectNotFound', 'Attachment not found', {
    objectType: 'attachment',
    objectId,
  })
}

/**
 * createAccessUrl 签发前的完整校验：按 id 加载资源（不存在 404）、验 ref↔DB 元数据一致、判归属（403）。
 * 错误码与顺序对齐对应读路径：附件 mismatch=404（不泄露）；Workfile 归属 403 先于 mismatch 409。
 * 内容状态（已删 409 / 超大 413）不在此处判，由 GET 单点返回。
 */
export async function assertFileRefReadable(
  db: RepoPermissionDb,
  actor: RepoReadActor,
  ref: string,
): Promise<void> {
  if (ref.startsWith('mention://attachment/')) {
    const location = parseAttachmentRef(ref)
    const [row] = await db
      .select()
      .from(attachments)
      .where(eq(attachments.id, location.id))
      .limit(1)
    if (!row || !attachmentLocationMatches(row, location)) {
      if (row) console.warn('[attachment] reference does not match metadata', { ref })
      throw attachmentNotFound(location.id)
    }
    await assertAttachmentReadable(db, row, actor)
    return
  }
  if (ref.startsWith('mention://workfile/')) {
    const location = parseWorkfileRef(ref)
    const [row] = await db
      .select({ workfile: workfiles, ownerUserId: computers.ownerUserId })
      .from(workfiles)
      .leftJoin(computers, eq(computers.id, workfiles.computerId))
      .where(eq(workfiles.id, location.id))
    if (!row) throw new RpcError('ObjectNotFound', 'Workfile not found')
    await assertWorkfileReadable(
      db,
      { ownerUserId: row.ownerUserId, sourceTaskId: row.workfile.sourceTaskId },
      actor,
    )
    if (!workfileLocationMatches(row.workfile, location))
      throw new RpcError('WorkfileReferenceMismatch', 'Workfile reference does not match metadata')
    return
  }
  throw new RpcError('InvalidParams', 'Unsupported file reference')
}
