import { readFileSync } from 'node:fs'
import { attachmentFilePath, parseAttachmentRef } from './attachment-ref.js'
import type { BinaryResult } from './binary-result.js'
import { RpcError, type RpcHandler } from './rpc.js'

export function readAttachmentBinary(ctx: Parameters<RpcHandler>[0], value: string): BinaryResult {
  const location = parseAttachmentRef(value)
  const row = ctx.deps.db.sqlite.prepare('SELECT * FROM attachments WHERE id=?').get(location.id) as
    | Record<string, unknown>
    | undefined
  if (!row) throw new RpcError('ObjectNotFound', 'Attachment not found')
  let bytes: Buffer
  try {
    bytes = readFileSync(attachmentFilePath(ctx.deps.attachmentDir, location))
  } catch {
    throw new RpcError('ObjectNotFound', 'Attachment not found')
  }
  return {
    kind: 'binary',
    bytes,
    filename: String(row.filename),
    mediaType: String(row.mediaType),
  }
}
