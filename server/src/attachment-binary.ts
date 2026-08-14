import { readFileSync } from 'node:fs'
import { attachmentPath } from './attachment-path.js'
import type { BinaryResult } from './binary-result.js'
import { RpcError, type RpcHandler } from './rpc.js'

const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const ATTACHMENT_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ATTACHMENT_MEDIA_TYPE = /^[-+.A-Za-z0-9]+\/[-+.A-Za-z0-9]+$/
const CANONICAL_ATTACHMENT_REF = /^attachment:\/\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/

export function readAttachmentBinary(
  ctx: Parameters<RpcHandler>[0],
  attachmentRef: string,
): BinaryResult {
  const match = CANONICAL_ATTACHMENT_REF.exec(attachmentRef)
  const ref = match?.[1]
  if (!ref || ref.split('/').some((segment) => !segment || segment === '.' || segment === '..'))
    throw new RpcError('InvalidParams', 'Invalid attachment reference')
  const row = ctx.deps.db.sqlite
    .prepare("SELECT * FROM attachments WHERE contentRef=? AND status='ready'")
    .get(ref) as Record<string, unknown> | undefined
  if (!row) throw new RpcError('ObjectNotFound', 'Attachment not found')

  const { sizeBytes, filename, mediaType } = row
  if (
    !Number.isSafeInteger(sizeBytes) ||
    (sizeBytes as number) < 0 ||
    (sizeBytes as number) > MAX_ATTACHMENT_BYTES ||
    typeof filename !== 'string' ||
    !ATTACHMENT_FILENAME.test(filename) ||
    typeof mediaType !== 'string' ||
    !ATTACHMENT_MEDIA_TYPE.test(mediaType)
  )
    throw new RpcError('AttachmentNotReady', 'Attachment metadata is invalid')

  let bytes: Buffer
  try {
    bytes = readFileSync(attachmentPath(ctx.deps.attachmentDir, ref))
  } catch {
    throw new RpcError('AttachmentNotReady', 'Attachment bytes missing')
  }
  if (bytes.length !== sizeBytes)
    throw new RpcError('AttachmentNotReady', 'Attachment size mismatch')
  return { kind: 'binary', bytes, filename, mediaType }
}
