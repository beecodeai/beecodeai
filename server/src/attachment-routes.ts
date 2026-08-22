import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { createAttachmentId } from './attachment-id.js'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from './attachment-limits.js'
import {
  type AttachmentLocation,
  attachmentDate,
  attachmentExtension,
  attachmentFilePath,
  attachmentRef,
} from './attachment-ref.js'
import { parse, type Register, stamp } from './business-shared.js'
import { attachments, tasks } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { RpcError, type RpcHandler } from './rpc.js'

function location(row: typeof attachments.$inferSelect): AttachmentLocation {
  return { date: attachmentDate(row.createdAt), id: row.id, extension: row.extension }
}

export function publicAttachment(row: typeof attachments.$inferSelect): Record<string, unknown> {
  return {
    id: row.id,
    attachmentRef: attachmentRef(location(row)),
    filename: row.filename,
    mediaType: row.mediaType,
    sizeBytes: row.sizeBytes,
  }
}

export const AttachmentUploadMetadataSchema = z.object({
  taskId: z.number().int().positive().optional(),
  filename: z.string().min(1),
  mediaType: z.string().min(1),
})

function notFound(type: string, id: string | number): never {
  throw new RpcError('ObjectNotFound', `${type} not found`, {
    objectType: type,
    objectId: String(id),
  })
}

export async function commitAttachment(
  deps: ServerDependencies,
  input: z.infer<typeof AttachmentUploadMetadataSchema> & { tempPath: string; sizeBytes: number },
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
  if (actual.size !== input.sizeBytes)
    throw new RpcError('InternalError', 'Attachment size mismatch')
  if (input.taskId) {
    const [task] = await deps.db.orm
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
    if (!task) notFound('task', input.taskId)
  }
  const id = createAttachmentId()
  const createdAt = stamp()
  const extension = attachmentExtension(input.filename)
  const final = attachmentFilePath(deps.attachmentDir, {
    date: attachmentDate(createdAt),
    id,
    extension,
  })
  await mkdir(dirname(final), { recursive: true })
  try {
    await rename(input.tempPath, final)
    const [row] = await deps.db.orm
      .insert(attachments)
      .values({
        id,
        taskId: input.taskId ?? null,
        filename: input.filename,
        extension,
        mediaType: input.mediaType,
        sizeBytes: input.sizeBytes,
        createdAt,
      })
      .returning()
    if (!row) throw new Error('AttachmentInsertFailed')
    return publicAttachment(row)
  } catch (error) {
    await rm(input.tempPath, { force: true })
    await rm(final, { force: true })
    throw error
  }
}

const attachmentUpload: RpcHandler = async (ctx, raw) => {
  const p = parse(AttachmentUploadMetadataSchema.extend({ bytes: z.instanceof(Uint8Array) }), raw)
  const tempPath = attachmentFilePath(ctx.deps.attachmentDir, {
    date: attachmentDate(stamp()),
    id: createAttachmentId(),
    extension: 'uploading',
  })
  await mkdir(dirname(tempPath), { recursive: true })
  try {
    await writeFile(tempPath, p.bytes)
    return await commitAttachment(ctx.deps, { ...p, tempPath, sizeBytes: p.bytes.byteLength })
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  const [row] = await ctx.deps.db.orm.select().from(attachments).where(eq(attachments.id, p.id))
  if (!row) notFound('attachment', p.id)
  return publicAttachment(row)
}

const attachmentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  let original = ''
  let quarantine = ''
  let renamed = false
  try {
    await ctx.deps.db.orm.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(attachments)
        .where(eq(attachments.id, p.id))
        .for('update')
      if (!row) notFound('attachment', p.id)
      original = attachmentFilePath(ctx.deps.attachmentDir, location(row))
      quarantine = `${original}.quarantine-${randomUUID()}`
      await rename(original, quarantine)
      renamed = true
      await tx.delete(attachments).where(eq(attachments.id, p.id))
    })
  } catch (error) {
    if (renamed) {
      try {
        await rename(quarantine, original)
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], 'Attachment rollback restore failed')
      }
    }
    throw error
  }
  await rm(quarantine)
  return { deleted: true }
}

export function registerAttachmentRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'attachment/upload': attachmentUpload,
    'attachment/get': attachmentGet,
    'attachment/delete': attachmentDelete,
  }))
    register(method, handler)
}
