import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { attachmentPath } from './attachment-path.js'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  uuid,
} from './business-shared.js'
import type { ServerDependencies } from './dependencies.js'
import { extractAttachmentRefs as extractRefs } from './markdown-attachments.js'
import { RpcError, type RpcHandler } from './rpc.js'

function publicAttachment(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    attachmentRef: `attachment://${String(row.contentRef)}`,
    filename: row.filename,
    mediaType: row.mediaType,
    sizeBytes: row.sizeBytes,
  }
}

export const AttachmentUploadMetadataSchema = z.object({
  taskId: z.string(),
  filename: z.string().min(1),
  mediaType: z.string().min(1),
})

export function commitTaskAttachment(
  deps: ServerDependencies,
  input: z.infer<typeof AttachmentUploadMetadataSchema> & { tempPath: string; sizeBytes: number },
): Record<string, unknown> {
  const db = deps.db.sqlite
  if (!get(db, 'tasks', input.taskId)) nf('task', input.taskId)
  const aid = uuid('attachment')
  const ref = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}/${randomUUID()}${input.filename.includes('.') ? `.${input.filename.split('.').pop()}` : ''}`
  const final = attachmentPath(deps.attachmentDir, ref)
  mkdirSync(dirname(final), { recursive: true })
  try {
    renameSync(input.tempPath, final)
    const t = stamp()
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      aid,
      input.taskId,
      'task',
      input.taskId,
      input.filename,
      input.mediaType,
      input.sizeBytes,
      ref,
      'ready',
      t,
      t,
    )
  } catch (error) {
    rmSync(input.tempPath, { force: true })
    rmSync(final, { force: true })
    throw error
  }
  return publicAttachment(get(db, 'attachments', aid) as Record<string, unknown>)
}

const attachmentUpload: RpcHandler = async (ctx, raw) => {
  const p = parse(AttachmentUploadMetadataSchema.extend({ bytes: z.instanceof(Uint8Array) }), raw)
  const tempPath = `${attachmentPath(ctx.deps.attachmentDir, randomUUID())}.tmp`
  mkdirSync(dirname(tempPath), { recursive: true })
  try {
    writeFileSync(tempPath, p.bytes)
    return commitTaskAttachment(ctx.deps, {
      taskId: p.taskId,
      filename: p.filename,
      mediaType: p.mediaType,
      tempPath,
      sizeBytes: p.bytes.byteLength,
    })
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}
const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw),
    r = get(sql(ctx), 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  return publicAttachment(r)
}
const attachmentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw),
    db = sql(ctx),
    r = get(db, 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  const used = (
    db
      .prepare("SELECT payload FROM taskEvents WHERE type IN ('comment','workflow_action')")
      .all() as Array<{ payload: string }>
  ).some((x) => extractRefs(JSON.parse(x.payload).content ?? '').has(r.contentRef as string))
  if (used) throw new RpcError('ObjectInUse', 'Attachment is referenced')
  rmSync(attachmentPath(ctx.deps.attachmentDir, r.contentRef as string), { force: true })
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
