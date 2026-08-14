import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { readAttachmentBinary } from './attachment-binary.js'
import { attachmentPath } from './attachment-path.js'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  strict,
  uuid,
} from './business-shared.js'
import { extractAttachmentRefs as extractRefs } from './markdown-attachments.js'
import { resolveRequestAuthor } from './request-author-context.js'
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

const attachmentUpload: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        taskId: z.string(),
        filename: z.string().min(1),
        mediaType: z.string().min(1),
        bytes: z.instanceof(Uint8Array),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.taskId)) nf('task', p.taskId)
  const aid = uuid('attachment'),
    ref = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}/${randomUUID()}${p.filename.includes('.') ? `.${p.filename.split('.').pop()}` : ''}`,
    final = attachmentPath(ctx.deps.attachmentDir, ref),
    tmp = `${final}.tmp`
  mkdirSync(dirname(final), { recursive: true })
  try {
    writeFileSync(tmp, p.bytes)
    renameSync(tmp, final)
    const t = stamp()
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      aid,
      p.taskId,
      'task',
      p.taskId,
      p.filename,
      p.mediaType,
      p.bytes.byteLength,
      ref,
      'ready',
      t,
      t,
    )
  } catch (e) {
    rmSync(tmp, { force: true })
    rmSync(final, { force: true })
    throw e
  }
  return publicAttachment(get(db, 'attachments', aid) as Record<string, unknown>)
}
const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    r = get(sql(ctx), 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  return publicAttachment(r)
}
const attachmentDownload: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ taskId: z.string(), attachmentRef: z.string() }), raw)
  const author = resolveRequestAuthor(ctx)
  if (author.type === 'agent' && author.taskId !== p.taskId)
    throw new RpcError('PermissionDenied', 'Session context Task mismatch')
  return readAttachmentBinary(ctx, p.taskId, p.attachmentRef)
}
const attachmentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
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
    'attachment/download': attachmentDownload,
    'attachment/delete': attachmentDelete,
  }))
    register(method, handler)
}
