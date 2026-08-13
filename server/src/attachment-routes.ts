import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { attachmentPath } from './attachment-path.js'
import type { BinaryResult } from './binary-result.js'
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
import { RpcError, type RpcHandler } from './rpc.js'

const attachmentUpload: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        task_id: z.string(),
        filename: z.string().min(1),
        media_type: z.string().min(1),
        bytes: z.instanceof(Uint8Array),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.task_id)) nf('task', p.task_id)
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
      p.task_id,
      'task',
      p.task_id,
      p.filename,
      p.media_type,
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
  return get(db, 'attachments', aid)
}
const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    r = get(sql(ctx), 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  return r
}
const attachmentDownload: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().optional(), ref: z.string().optional() }), raw)
  if (!p.id && !p.ref) throw new RpcError('InvalidParams', 'id or ref required')
  const r = (
    p.id
      ? get(sql(ctx), 'attachments', p.id)
      : sql(ctx)
          .prepare('SELECT * FROM attachments WHERE content_ref=?')
          .get((p.ref ?? '').replace(/^attachment:\/\//, ''))
  ) as Record<string, unknown> | undefined
  if (!r) nf('attachment', p.id ?? (p.ref as string))
  if (r.status !== 'ready') throw new RpcError('AttachmentNotReady', 'Attachment not ready')
  const path = attachmentPath(ctx.deps.attachmentDir, r.content_ref as string)
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch {
    throw new RpcError('AttachmentNotReady', 'Attachment bytes missing')
  }
  return {
    kind: 'binary',
    bytes,
    filename: r.filename as string,
    mediaType: r.media_type as string,
  } satisfies BinaryResult
}
const attachmentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx),
    r = get(db, 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  const used = (
    db
      .prepare("SELECT payload FROM task_events WHERE type IN ('comment','workflow_action')")
      .all() as Array<{ payload: string }>
  ).some((x) => extractRefs(JSON.parse(x.payload).content ?? '').has(r.content_ref as string))
  if (used) throw new RpcError('ObjectInUse', 'Attachment is referenced')
  rmSync(attachmentPath(ctx.deps.attachmentDir, r.content_ref as string), { force: true })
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
