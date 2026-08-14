import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { readAttachmentBinary } from './attachment-binary.js'
import { attachmentPath } from './attachment-path.js'
import { parse, type Register, sql, stamp, strict, uuid } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import type { RpcHandler } from './rpc.js'

const download: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ sessionId: z.string(), attachmentRef: z.string() }), raw)
  const authority = sessionAuthority(sql(ctx), p.sessionId)
  return readAttachmentBinary(ctx, String(authority.task.id), p.attachmentRef)
}
const upload: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        sessionId: z.string(),
        filename: z.string().min(1),
        mediaType: z.string().min(1),
        bytes: z.instanceof(Uint8Array),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId),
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
      p.mediaType,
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
    attachmentRef: ref,
    filename: p.filename,
    mediaType: p.mediaType,
    sizeBytes: p.bytes.length,
  }
}
export function registerDaemonAttachmentRoutes(r: Register) {
  r('daemon/attachment/download', download)
  r('daemon/attachment/upload', upload)
}
