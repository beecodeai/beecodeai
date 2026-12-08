import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { assertAttachmentReadable, assertTaskAttachmentReadable } from './attachment-access.js'
import { attachmentReadError } from './attachment-binary.js'
import {
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentUploadTooLargeMessage,
} from './attachment-limits.js'
import { attachmentExtension, attachmentFilePath, attachmentRef } from './attachment-ref.js'
import { loadAttachmentById } from './attachment-resolve.js'
import { parse, type Register, stamp } from './business-shared.js'
import { attachments, tasks } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { assertDocumentOrThrow } from './document-validation.js'
import { resolveFileContentType } from './mime-resolver.js'
import { type RepoReadActor, requireRepoReadActor } from './repo-visibility.js'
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
    contentHash: Buffer
    actor: RepoReadActor
    isAgentUpload: boolean
    requestId: string
  },
): Promise<Record<string, unknown>> {
  if (
    !Number.isSafeInteger(input.sizeBytes) ||
    input.sizeBytes < 0 ||
    input.sizeBytes > ATTACHMENT_UPLOAD_MAX_BYTES
  )
    throw new RpcError('PayloadTooLarge', attachmentUploadTooLargeMessage(), {
      maxBytes: ATTACHMENT_UPLOAD_MAX_BYTES,
    })
  const actual = await stat(input.tempPath)
  if (actual.size > ATTACHMENT_UPLOAD_MAX_BYTES)
    throw new RpcError('PayloadTooLarge', attachmentUploadTooLargeMessage(), {
      maxBytes: ATTACHMENT_UPLOAD_MAX_BYTES,
    })
  if (actual.size !== input.sizeBytes) throw new RpcError('InternalError', '附件大小不一致')
  const createdAt = stamp()
  const extension = attachmentExtension(input.filename)
  // 上传口：Agent 上传的 Markdown 文档先做文档校验（格式 + 附件引用）；失败不落附件行，临时文件由外层清理。
  const mediaType = await resolveFileContentType(input.filename, input.tempPath)
  if (input.isAgentUpload && mediaType.startsWith('text/markdown')) {
    const content = await readFile(input.tempPath, 'utf8')
    await assertDocumentOrThrow(deps, content, input.filename, input.requestId)
  }
  let final: string | undefined
  try {
    const result = await deps.db.orm.transaction(async (tx) => {
      if (input.taskId) {
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for('update')
        if (!task) notFound('task', input.taskId)
        // 上传与读侧共用同一判据（软删库/团队、system 团队、团队成员）。
        await assertTaskAttachmentReadable(tx, input.taskId, input.actor)
        // 幂等复用：同任务、同文件名、同内容的上传直接返回已有附件，不落第二行/第二份文件。
        // 判重依赖上面 tasks 行的 FOR UPDATE：同任务的上传与评论认领在这里串行，后到者能读到
        // 先到者已提交的行，所以不需要唯一索引兜底。
        const [existing] = await tx
          .select()
          .from(attachments)
          .where(
            and(
              eq(attachments.taskId, input.taskId),
              eq(attachments.contentHash, input.contentHash),
              eq(attachments.filename, input.filename),
            ),
          )
          .orderBy(attachments.id)
          .limit(1)
        if (existing) return { row: existing, reused: true }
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
          contentHash: input.contentHash,
          createdAt,
        })
        .returning()
      if (!inserted) throw new Error('AttachmentInsertFailed')
      final = attachmentFilePath(deps.attachmentDir, inserted)
      await mkdir(dirname(final), { recursive: true })
      await rename(input.tempPath, final)
      if (inserted.taskId !== null && isIndexableAttachment(inserted.filename))
        await enqueueSearchRefresh(tx, 'attachment', inserted.id, createdAt)
      return { row: inserted, reused: false }
    })
    if (result.reused) await rm(input.tempPath, { force: true })
    return publicAttachment(deps, result.row)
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
