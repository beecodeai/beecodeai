import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from './attachment-limits.js'
import { attachmentFilePath, parseAttachmentRef } from './attachment-ref.js'
import type { BinaryResult } from './binary-result.js'
import { attachments } from './db/schema.js'
import { resolveFileContentType } from './mime-resolver.js'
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
  if (row.contentDeletedAt !== null)
    throw new RpcError('AttachmentContentDeleted', 'Temporary credential content was deleted')
  if (row.sizeBytes > ATTACHMENT_MAX_BYTES)
    throw new RpcError('PayloadTooLarge', attachmentTooLargeMessage(), {
      maxBytes: ATTACHMENT_MAX_BYTES,
    })
  const filePath = attachmentFilePath(ctx.deps.attachmentDir, location)
  const mediaType = await resolveFileContentType(row.filename, filePath).catch(() => {
    throw new RpcError('InternalError', 'Attachment storage read failed')
  })
  const handle = await open(filePath, 'r').catch(() => {
    throw new RpcError('InternalError', 'Attachment storage read failed')
  })
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size !== row.sizeBytes) {
      throw new Error('Attachment size mismatch')
    }
    return {
      kind: 'binary',
      stream: Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>,
      sizeBytes: row.sizeBytes,
      filename: row.filename,
      mediaType,
      isTemporaryCredential: row.isTemporaryCredential,
    }
  } catch {
    await handle.close().catch(() => undefined)
    throw new RpcError('InternalError', 'Attachment storage read failed')
  }
}
