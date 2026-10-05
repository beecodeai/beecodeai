import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { assertAttachmentReadable } from './attachment-access.js'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from './attachment-limits.js'
import {
  attachmentDate,
  attachmentFilePath,
  attachmentLocationMatches,
  parseAttachmentRef,
} from './attachment-ref.js'
import type { BinaryResult } from './binary-result.js'
import { attachments } from './db/schema.js'
import { resolveFileContentType } from './mime-resolver.js'
import type { RepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'

/**
 * 读盘错误分类：字节缺失（ENOENT/ENOTDIR）是"附件不存在"（4xx），
 * 其余 I/O 故障与长度漂移才是存储故障（5xx）。响应只带安全文案，原始 errno 只进服务端日志。
 */
export function attachmentReadError(error: unknown): RpcError {
  if (error instanceof RpcError) return error
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    console.error('[attachment] stored file is missing', { code })
    return new RpcError('ObjectNotFound', '附件不存在')
  }
  console.error('[attachment] storage read failed', { code: code ?? 'unknown' })
  return new RpcError('InternalError', '附件存储读取失败')
}

/**
 * 解析单段 Range（bytes=start-end / bytes=start- / bytes=-suffix）。
 * 语法非法或不可满足时返回 null，由调用方退化为整段 200，避免多段复杂度。
 */
export function parseByteRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (startRaw === '' && endRaw === '') return null
  if (total <= 0) return null
  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    return { start: Math.max(0, total - suffix), end: total - 1 }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start >= total) return null
  const end = endRaw === '' ? total - 1 : Math.min(Number(endRaw), total - 1)
  if (!Number.isSafeInteger(end) || end < start) return null
  return { start, end }
}

export async function readAttachmentBinary(
  ctx: Parameters<RpcHandler>[0],
  value: string,
  actor: RepoReadActor,
  rangeHeader?: string,
): Promise<BinaryResult> {
  const requested = parseAttachmentRef(value)
  const [row] = await ctx.deps.db.orm
    .select()
    .from(attachments)
    .where(eq(attachments.id, requested.id))
  if (!row)
    throw new RpcError('ObjectNotFound', '附件不存在', {
      objectType: 'attachment',
      objectId: requested.id,
    })
  // 附件身份是全局唯一 id；date/extension 属于 canonical 元数据。
  // 请求 ref 与 DB 行不一致 ⇒ 该 ref 不指向任何附件，按 4xx 拒绝，不用请求值拼路径。
  const canonical = { date: attachmentDate(row.createdAt), id: row.id, extension: row.extension }
  if (!attachmentLocationMatches(row, requested)) {
    console.warn('[attachment] reference does not match metadata', { ref: value })
    throw new RpcError('ObjectNotFound', '附件不存在', {
      objectType: 'attachment',
      objectId: requested.id,
    })
  }
  if (row.sizeBytes > ATTACHMENT_MAX_BYTES)
    throw new RpcError('PayloadTooLarge', attachmentTooLargeMessage(), {
      maxBytes: ATTACHMENT_MAX_BYTES,
    })
  // B1：归属判定（孤儿 + 已挂）放在 413 之后、开文件之前，保持既有资源上限语义。
  await assertAttachmentReadable(ctx.deps.db.orm, row, actor)
  const filePath = attachmentFilePath(ctx.deps.attachmentDir, canonical)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const mediaType = await resolveFileContentType(row.filename, filePath)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size !== row.sizeBytes) {
      throw new Error('Attachment size mismatch')
    }
    const range = parseByteRange(rangeHeader, stat.size)
    if (range) {
      return {
        kind: 'binary',
        stream: Readable.toWeb(
          handle.createReadStream({ start: range.start, end: range.end }),
        ) as ReadableStream<Uint8Array>,
        sizeBytes: range.end - range.start + 1,
        filename: row.filename,
        mediaType,
        range: { ...range, total: stat.size },
        acceptRanges: true,
      }
    }
    return {
      kind: 'binary',
      stream: Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>,
      sizeBytes: row.sizeBytes,
      filename: row.filename,
      mediaType,
      acceptRanges: true,
    }
  } catch (error) {
    await handle?.close().catch(() => undefined)
    throw attachmentReadError(error)
  }
}
