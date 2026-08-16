import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { createAttachmentId } from './attachment-id.js'
import {
  attachmentDate,
  attachmentExtension,
  attachmentFilePath,
  attachmentRef,
} from './attachment-ref.js'
import { IdSchema, parse, type Register, sql, stamp } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import type { RpcHandler } from './rpc.js'

const upload: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        sessionId: IdSchema,
        filename: z.string().min(1),
        mediaType: z.string().min(1),
        bytes: z.instanceof(Uint8Array),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId),
    id = createAttachmentId(),
    at = stamp(),
    location = {
      date: attachmentDate(at),
      id,
      extension: attachmentExtension(p.filename),
    },
    final = attachmentFilePath(ctx.deps.attachmentDir, location),
    tmp = `${final}.tmp`
  mkdirSync(dirname(final), { recursive: true })
  try {
    writeFileSync(tmp, p.bytes)
    renameSync(tmp, final)
    db.prepare(
      'INSERT INTO attachments(id,taskId,filename,extension,mediaType,sizeBytes,createdAt) VALUES(?,?,?,?,?,?,?)',
    ).run(id, a.task.id, p.filename, location.extension, p.mediaType, p.bytes.length, at)
  } catch (e) {
    rmSync(tmp, { force: true })
    rmSync(final, { force: true })
    throw e
  }
  return {
    id,
    attachmentRef: attachmentRef(location),
    filename: p.filename,
    mediaType: p.mediaType,
    sizeBytes: p.bytes.length,
  }
}
export function registerDaemonAttachmentRoutes(r: Register) {
  r('daemon/attachment/upload', upload)
}
