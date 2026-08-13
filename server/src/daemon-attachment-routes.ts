import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { attachmentPath } from './attachment-path.js'
import type { BinaryResult } from './binary-result.js'
import { parse, type Register, sql, stamp, strict, uuid } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import { RpcError, type RpcHandler } from './rpc.js'

const download: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ session_id: z.string(), attachment_ref: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.session_id),
    ref = p.attachment_ref.replace(/^attachment:\/\//, ''),
    r = db
      .prepare("SELECT * FROM attachments WHERE task_id=? AND content_ref=? AND status='ready'")
      .get(a.task.id, ref) as Record<string, unknown> | undefined
  if (!r) throw new RpcError('ObjectNotFound', 'Attachment not found')
  const path = attachmentPath(ctx.deps.attachmentDir, ref)
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch {
    throw new RpcError('AttachmentNotReady', 'Attachment bytes missing')
  }
  if (bytes.length !== r.size_bytes)
    throw new RpcError('AttachmentNotReady', 'Attachment size mismatch')
  return {
    kind: 'binary',
    bytes,
    filename: String(r.filename),
    mediaType: String(r.media_type),
  } satisfies BinaryResult
}
const upload: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        session_id: z.string(),
        filename: z.string().min(1),
        media_type: z.string().min(1),
        bytes: z.instanceof(Uint8Array),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.session_id),
    ref = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}/${randomUUID()}${p.filename.includes('.') ? `.${p.filename.split('.').pop()}` : ''}`,
    final = attachmentPath(ctx.deps.attachmentDir, ref),
    tmp = `${final}.tmp`,
    id = uuid('attachment'),
    at = stamp()
  mkdirSync(dirname(final), { recursive: true })
  try {
    writeFileSync(tmp, p.bytes)
    renameSync(tmp, final)
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      id,
      a.task.id,
      'task',
      a.task.id,
      p.filename,
      p.media_type,
      p.bytes.length,
      ref,
      'ready',
      at,
      at,
    )
  } catch (e) {
    rmSync(tmp, { force: true })
    rmSync(final, { force: true })
    throw e
  }
  return {
    id,
    attachment_ref: ref,
    filename: p.filename,
    media_type: p.media_type,
    size_bytes: p.bytes.length,
  }
}
export function registerDaemonAttachmentRoutes(r: Register) {
  r('daemon/attachment/download', download)
  r('daemon/attachment/upload', upload)
}
