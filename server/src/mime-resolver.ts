import { open } from 'node:fs/promises'
import { charset as mimeCharset, lookup as mimeLookup } from 'mime-types'

/**
 * 未知扩展名正文的探测窗口。
 * 与 Git buffer_is_binary() 的 FIRST_FEW_BYTES（xdiff-interface.c）一致：
 * 样本内含 null byte 视为二进制，否则视为文本；窗口外的字节不参与判定。
 */
const PROBE_LIMIT_BYTES = 8000

const MIME_OVERRIDES: Record<string, string> = {
  ts: 'text/javascript',
  tsx: 'text/javascript',
  py: 'text/x-python',
}

const TEXT_APPLICATION_MIMES = new Set([
  'application/xml',
  'application/javascript',
  'application/typescript',
])

function addCharset(mime: string): string {
  const charset = mimeCharset(mime)
  if (charset) return `${mime}; charset=${charset.toLowerCase()}`
  if (mime.startsWith('text/') || TEXT_APPLICATION_MIMES.has(mime)) {
    return `${mime}; charset=utf-8`
  }
  return mime
}

/** Layer 1/2：封闭 override + mime-types 标准库。扩展名未知时返回 undefined。 */
export function resolveKnownContentType(filename: string): string | undefined {
  const extension = filename.split('.').pop()?.toLowerCase() ?? ''
  const mime = MIME_OVERRIDES[extension] ?? mimeLookup(extension) ?? undefined
  return mime ? addCharset(mime) : undefined
}

/** Layer 3：未知扩展名按样本判定——含 null byte 为二进制，否则为文本。 */
export function resolveSampleContentType(filename: string, sample: Uint8Array): string {
  return (
    resolveKnownContentType(filename) ??
    (sample.includes(0) ? 'application/octet-stream' : 'text/plain')
  )
}

/** 面向本地磁盘文件的入口：已知扩展名零读取，未知扩展名探测前 8000 bytes。 */
export async function resolveFileContentType(filename: string, filePath: string): Promise<string> {
  const known = resolveKnownContentType(filename)
  if (known) return known

  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(PROBE_LIMIT_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, PROBE_LIMIT_BYTES, 0)
    return buffer.subarray(0, bytesRead).includes(0) ? 'application/octet-stream' : 'text/plain'
  } finally {
    await handle.close()
  }
}
