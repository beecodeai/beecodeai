import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { assertAttachmentReadable } from './attachment-access.js'
import { attachmentReadError } from './attachment-binary.js'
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
import { resolveFileContentType } from './mime-resolver.js'
import {
  canReadRepo,
  type RepoReadActor,
  repoPermissionDenied,
  requireRepoReadActor,
} from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'

function location(row: typeof attachments.$inferSelect): AttachmentLocation {
  return { date: attachmentDate(row.createdAt), id: row.id, extension: row.extension }
}

async function publicAttachment(
  deps: ServerDependencies,
  row: typeof attachments.$inferSelect,
): Promise<Record<string, unknown>> {
  const mediaType = await resolveFileContentType(
    row.filename,
    attachmentFilePath(deps.attachmentDir, location(row)),
  ).catch((error) => {
    throw attachmentReadError(error)
  })
  return {
    id: row.id,
    attachmentRef: attachmentRef(location(row)),
    filename: row.filename,
    mediaType,
    sizeBytes: row.sizeBytes,
  }
}

export const AttachmentUploadMetadataSchema = z.object({
  taskId: z.number().int().positive().optional(),
  filename: z.string().min(1),
})

function notFound(type: string, id: string | number): never {
  throw new RpcError('ObjectNotFound', `${type} not found`, {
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
  if (actual.size !== input.sizeBytes)
    throw new RpcError('InternalError', 'Attachment size mismatch')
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
    const row = await deps.db.orm.transaction(async (tx) => {
      if (input.taskId) {
        const [task] = await tx
          .select({ id: tasks.id, repoId: tasks.repoId })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for('update')
        if (!task) notFound('task', input.taskId)
        if (!input.actor.isSuperAdmin && !(await canReadRepo(tx, input.actor, Number(task.repoId))))
          repoPermissionDenied()
      }
      await rename(input.tempPath, final)
      const [inserted] = await tx
        .insert(attachments)
        .values({
          id,
          taskId: input.taskId ?? null,
          createdByUserId: input.actor.userId,
          filename: input.filename,
          extension,
          sizeBytes: input.sizeBytes,
          createdAt,
        })
        .returning()
      return inserted
    })
    if (!row) throw new Error('AttachmentInsertFailed')
    return publicAttachment(deps, row)
  } catch (error) {
    await rm(input.tempPath, { force: true })
    await rm(final, { force: true })
    throw error
  }
}

const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  const [row] = await ctx.deps.db.orm.select().from(attachments).where(eq(attachments.id, p.id))
  if (!row) notFound('attachment', p.id)
  const actor = await requireRepoReadActor(ctx)
  await assertAttachmentReadable(ctx.deps.db.orm, row, actor)
  return publicAttachment(ctx.deps, row)
}

export function registerAttachmentRoutes(register: Register) {
  register('attachment/get', attachmentGet)
}
