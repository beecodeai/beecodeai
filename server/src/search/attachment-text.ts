import { open } from 'node:fs/promises'
import { resolveKnownContentType } from '../mime-resolver.js'

/** 单附件参与搜索的正文上限：限制内存、索引体积与单次写请求体。 */
export const ATTACHMENT_SEARCH_TEXT_MAX_BYTES = 256 * 1024

const MARKDOWN_MEDIA_TYPE = /^text\/(?:x-)?markdown(?:;|$)/

/**
 * 是否索引该附件：只认 Markdown，且只看文件名（与预览/下载共用 mime-resolver 的扩展名查表）。
 * 未知扩展名不按内容猜 Markdown——Markdown 没有可靠的 magic number。
 */
export function isIndexableAttachment(filename: string): boolean {
  const mediaType = resolveKnownContentType(filename)
  return mediaType !== undefined && MARKDOWN_MEDIA_TYPE.test(mediaType)
}

/**
 * 读取附件开头最多 ATTACHMENT_SEARCH_TEXT_MAX_BYTES 字节并解码为文本。
 *
 * - 只读前缀，不读全文；按字节截断，避免先解码全文导致上限失效。
 * - TextDecoder 流式解码且不 flush：末尾被切断的半个字符直接丢弃，不产生 U+FFFD；BOM 自动去掉。
 * - 含 NUL 视为二进制，返回 null。
 * - 读取失败返回 null 并记日志，不向 outbox 抛错：附件正文不可变，永久性读失败重试不会成功，
 *   而抛错会让同批 100 条 outbox 一起卡在队头；修复存储后用 search/rebuild 补齐。
 *
 * 注意：附件没有删除/替换接口；将来若新增，必须同时补删除索引文档的流程。
 */
export async function readAttachmentText(
  filename: string,
  filePath: string,
  attachmentId?: number,
): Promise<string | null> {
  if (!isIndexableAttachment(filename)) return null

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const buffer = Buffer.allocUnsafe(ATTACHMENT_SEARCH_TEXT_MAX_BYTES)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const sample = buffer.subarray(0, offset)
    if (sample.includes(0)) return null
    const text = new TextDecoder('utf-8').decode(sample, { stream: true }).trim()
    return text.length > 0 ? text : null
  } catch (error) {
    console.error('[search] attachment text unreadable', {
      attachmentId,
      filename,
      code: (error as NodeJS.ErrnoException).code ?? 'unknown',
    })
    return null
  } finally {
    // 只影响句柄释放：EBADF / EIO 一类关闭错误，返回值已确定（正文 / null / 上面已记的读错误）。
    await handle?.close().catch(() => undefined)
  }
}
