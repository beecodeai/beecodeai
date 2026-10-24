import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { assertAttachmentReadable } from './attachment-access.js'
import { attachmentReadError } from './attachment-binary.js'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from './attachment-limits.js'
import { attachmentExtension, attachmentFilePath, attachmentRef } from './attachment-ref.js'
import { loadAttachmentById } from './attachment-resolve.js'
import { parse, type Register, stamp } from './business-shared.js'
import { attachments, repos, tasks } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { resolveFileContentType } from './mime-resolver.js'
import {
  canReadTeam,
  type RepoReadActor,
  repoPermissionDenied,
  requireRepoReadActor,
} from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { isIndexableAttachment } from './search/attachment-text.js'
import { enqueueSearchRefresh } from './search/search-outbox.js'

async function publicAttachment(
  deps: ServerDependencies,
  row: typeof attachments.$inferSelect,
): Promise<Record<string, unknown>> {
  const mediaType = await resolveFileContentType(
    row.filename,
    attachmentFilePath(deps.attachmentDir, row),
  ).catch((error) => {
    throw attachmentReadError(error)
  })
  return {
    id: String(row.id),
    attachmentRef: attachmentRef(row),
    filename: row.filename,
    mediaType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
  }
}

export const AttachmentUploadMetadataSchema = z.object({
  taskId: z.number().int().positive().optional(),
  filename: z.string().min(1),
})

function notFound(type: string, id: string | number): never {
  throw new RpcError('ObjectNotFound', '对象不存在', {
    objectType: type,
    objectId: String(id),
  })
}

export async function commitAttachment(
  deps: ServerDependencies,
  input: z.infer<typeof AttachmentUploadMetadataSchema> & {
    tempPath: string
    sizeBytes: number
    actor: RepoReadActor
  },
): Promise<Record<string, unknown>> {
  if (
    !Number.isSafeInteger(input.sizeBytes) ||
    input.sizeBytes < 0 ||
    input.sizeBytes > ATTACHMENT_MAX_BYTES
  )
    throw new RpcError('PayloadTooLarge', attachmentTooLargeMessage(), {
      maxBytes: ATTACHMENT_MAX_BYTES,
    })
  const actual = await stat(input.tempPath)
  if (actual.size > ATTACHMENT_MAX_BYTES)
    throw new RpcError('PayloadTooLarge', attachmentTooLargeMessage(), {
      maxBytes: ATTACHMENT_MAX_BYTES,
    })
  if (actual.size !== input.sizeBytes) throw new RpcError('InternalError', '附件大小不一致')
  const createdAt = stamp()
  const extension = attachmentExtension(input.filename)
  let final: string | undefined
  try {
    const row = await deps.db.orm.transaction(async (tx) => {
      if (input.taskId) {
        const [task] = await tx
          .select({ id: tasks.id, teamId: tasks.teamId, repoId: tasks.repoId })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for('update')
        if (!task) notFound('task', input.taskId)
        // 软删库的存量任务与读侧一致按不存在处理；无库任务不适用。
        if (task.repoId !== null) {
          const [repo] = await tx
            .select({ deletedAt: repos.deletedAt })
            .from(repos)
            .where(eq(repos.id, task.repoId))
            .limit(1)
          if ((!repo || repo.deletedAt !== null) && !input.actor.isSuperAdmin)
            repoPermissionDenied()
        }
        // 上传与读侧同一判据：任务所属团队的成员/超管；无库任务也不例外。
        if (!input.actor.isSuperAdmin && !(await canReadTeam(tx, input.actor, Number(task.teamId))))
          repoPermissionDenied()
      }
      // id 由数据库 identity 生成：先 insert 拿到 id，再按行拼 final 路径并落盘。
      const [inserted] = await tx
        .insert(attachments)
        .values({
          taskId: input.taskId ?? null,
          createdByUserId: input.actor.userId,
          filename: input.filename,
          extension,
          sizeBytes: input.sizeBytes,
          createdAt,
        })
        .returning()
      if (!inserted) throw new Error('AttachmentInsertFailed')
      final = attachmentFilePath(deps.attachmentDir, inserted)
      await mkdir(dirname(final), { recursive: true })
      await rename(input.tempPath, final)
      if (inserted.taskId !== null && isIndexableAttachment(inserted.filename))
        await enqueueSearchRefresh(tx, 'attachment', inserted.id, createdAt)
      return inserted
    })
    return publicAttachment(deps, row)
  } catch (error) {
    await rm(input.tempPath, { force: true })
    if (final) await rm(final, { force: true })
    throw error
  }
}

function attachmentId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) notFound('attachment', value)
  return id
}

const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  const row = await loadAttachmentById(ctx.deps.db.orm, attachmentId(p.id))
  if (!row) notFound('attachment', p.id)
  const actor = await requireRepoReadActor(ctx)
  await assertAttachmentReadable(ctx.deps.db.orm, row, actor)
  return publicAttachment(ctx.deps, row)
}

export function registerAttachmentRoutes(register: Register) {
  register('attachment/get', attachmentGet)
}
