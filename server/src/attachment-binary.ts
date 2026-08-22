import { readFile } from 'node:fs/promises'
import { eq } from 'drizzle-orm'
import { attachmentFilePath, parseAttachmentRef } from './attachment-ref.js'
import type { BinaryResult } from './binary-result.js'
import { attachments } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'

export async function readAttachmentBinary(
  ctx: Parameters<RpcHandler>[0],
  value: string,
): Promise<BinaryResult> {
  const location = parseAttachmentRef(value)
  const [row] = await ctx.deps.db.orm
    .select()
    .from(attachments)
    .where(eq(attachments.id, location.id))
  if (!row) throw new RpcError('ObjectNotFound', 'Attachment not found')
  let bytes: Buffer
  try {
    bytes = await readFile(attachmentFilePath(ctx.deps.attachmentDir, location))
  } catch {
    throw new RpcError('InternalError', 'Attachment storage read failed')
  }
  return { kind: 'binary', bytes, filename: row.filename, mediaType: row.mediaType }
}
