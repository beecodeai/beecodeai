import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { createAttachmentId } from './attachment-id.js'
import {
  type AttachmentLocation,
  attachmentDate,
  attachmentExtension,
  attachmentFilePath,
  attachmentRef,
} from './attachment-ref.js'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import type { ServerDependencies } from './dependencies.js'
import type { RpcHandler } from './rpc.js'

function location(row: Record<string, unknown>): AttachmentLocation {
  return {
    date: attachmentDate(Number(row.createdAt)),
    id: String(row.id),
    extension: String(row.extension),
  }
}

export function publicAttachment(row: Record<string, unknown>): Record<string, unknown> {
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

export function commitAttachment(
  deps: ServerDependencies,
  input: z.infer<typeof AttachmentUploadMetadataSchema> & { tempPath: string; sizeBytes: number },
): Record<string, unknown> {
  const db = deps.db.sqlite
  if (input.taskId && !get(db, 'tasks', input.taskId)) nf('task', input.taskId)
  const id = createAttachmentId()
  const createdAt = stamp()
  const extension = attachmentExtension(input.filename)
  const final = attachmentFilePath(deps.attachmentDir, {
    date: attachmentDate(createdAt),
    id,
    extension,
  })
  mkdirSync(dirname(final), { recursive: true })
  try {
    renameSync(input.tempPath, final)
    db.prepare(
      'INSERT INTO attachments(id,taskId,filename,extension,mediaType,sizeBytes,createdAt) VALUES(?,?,?,?,?,?,?)',
    ).run(
      id,
      input.taskId ?? null,
      input.filename,
      extension,
      input.mediaType,
      input.sizeBytes,
      createdAt,
    )
  } catch (error) {
    rmSync(input.tempPath, { force: true })
    rmSync(final, { force: true })
    throw error
  }
  return publicAttachment(get(db, 'attachments', id) as Record<string, unknown>)
}

const attachmentUpload: RpcHandler = async (ctx, raw) => {
  const p = parse(AttachmentUploadMetadataSchema.extend({ bytes: z.instanceof(Uint8Array) }), raw)
  const tempPath = attachmentFilePath(ctx.deps.attachmentDir, {
    date: attachmentDate(stamp()),
    id: createAttachmentId(),
    extension: 'uploading',
  })
  mkdirSync(dirname(tempPath), { recursive: true })
  try {
    writeFileSync(tempPath, p.bytes)
    return commitAttachment(ctx.deps, { ...p, tempPath, sizeBytes: p.bytes.byteLength })
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  const row = get(sql(ctx), 'attachments', p.id)
  if (!row) nf('attachment', p.id)
  return publicAttachment(row)
}

const attachmentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  const db = sql(ctx)
  const row = get(db, 'attachments', p.id)
  if (!row) nf('attachment', p.id)
  rmSync(attachmentFilePath(ctx.deps.attachmentDir, location(row)), { force: true })
  db.prepare('DELETE FROM attachments WHERE id=?').run(p.id)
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
