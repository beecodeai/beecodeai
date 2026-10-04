import { eq } from 'drizzle-orm'
import { assertAttachmentReadable } from './attachment-access.js'
import { parseAttachmentRef } from './attachment-ref.js'
import { assertAttachmentRefMatches, loadAttachmentById } from './attachment-resolve.js'
import { computers, workfiles } from './db/schema.js'
import { RpcError } from './errors.js'
import type { RepoPermissionDb, RepoReadActor } from './repo-visibility.js'
import { assertWorkfileReadable } from './workfile-access.js'
import { parseWorkfileRef, workfileLocationMatches } from './workfile-ref.js'

function attachmentNotFound(objectId: number | string): RpcError {
  return new RpcError('ObjectNotFound', '附件不存在', {
    objectType: 'attachment',
    objectId: String(objectId),
  })
}

/**
 * createAccessUrl 签发前的完整校验：按 id 加载资源（不存在 404）、验 ref↔DB 元数据一致（附件不符 409，
 * 与读取路径一致）、判归属（403）。
 * 内容状态（超大 413）不在此处判，由 GET 单点返回。
 */
export async function assertFileRefReadable(
  db: RepoPermissionDb,
  actor: RepoReadActor,
  ref: string,
): Promise<void> {
  if (ref.startsWith('mention://attachment/')) {
    const location = parseAttachmentRef(ref)
    const row = await loadAttachmentById(db, location.id)
    if (!row) throw attachmentNotFound(location.id)
    assertAttachmentRefMatches(row, { ref, id: location.id, extension: location.extension })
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
    if (!row) throw new RpcError('ObjectNotFound', '工作区文件不存在')
    await assertWorkfileReadable(
      db,
      { ownerUserId: row.ownerUserId, sourceTaskId: row.workfile.sourceTaskId },
      actor,
    )
    if (!workfileLocationMatches(row.workfile, location))
      throw new RpcError('WorkfileReferenceMismatch', '工作区文件引用与元数据不一致')
    return
  }
  throw new RpcError('InvalidParams', '不支持的文件引用')
}
