import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import { createAttachmentId } from './attachment-id.js'
import { attachmentDate, attachmentFilePath } from './attachment-ref.js'
import { commitAttachment } from './attachment-routes.js'
import { IdSchema, parse, type Register, stamp } from './business-shared.js'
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
  )
  const authority = await sessionAuthority(ctx.deps.db.orm, p.sessionId)
  const tempPath = attachmentFilePath(ctx.deps.attachmentDir, {
    date: attachmentDate(stamp()),
    id: createAttachmentId(),
    extension: 'uploading',
  })
  await mkdir(dirname(tempPath), { recursive: true })
  try {
    await writeFile(tempPath, p.bytes)
    return await commitAttachment(ctx.deps, {
      taskId: Number(authority.task.id),
      filename: p.filename,
      mediaType: p.mediaType,
      tempPath,
      sizeBytes: p.bytes.length,
    })
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

export function registerDaemonAttachmentRoutes(register: Register) {
  register('daemon/attachment/upload', upload)
}
