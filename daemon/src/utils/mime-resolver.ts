/**
 * MIME 类型解析 — 三层 fallback 策略
 *
 * Layer 1: Override map — 修正 mime-types 库的已知错误
 * Layer 2: mime-types 库 — IANA/Apache/Nginx 数据库（1200+ 扩展名）
 * Layer 3: 文本检测 — 文件头部采样 UTF-8 有效性 + null 字节检测
 */

import { charset as mimeCharset, lookup as mimeLookup } from 'mime-types'

// Layer 1: Override extensions where mime-types library returns wrong or no value
const MIME_OVERRIDES: Record<string, string> = {
  ts: 'text/javascript',
  tsx: 'text/javascript',
  py: 'text/x-python',
}

/** 检测 buffer 是否为文本内容（无 null 字节且为有效 UTF-8）。 */
export function isTextBuffer(buf: Buffer): boolean {
  if (buf.indexOf(0) !== -1) return false
  if (buf.length === 0) return true

  if (tryDecodeUtf8(buf)) return true

  // 末尾可能被采样截断了多字节 UTF-8 序列，尝试剥离后重试。
  // 只剥离「合法不完整序列」，避免把任意坏字节误判为文本。
  for (let strip = 1; strip <= 3 && strip <= buf.length; strip++) {
    const tail = buf.subarray(buf.length - strip)
    if (!isIncompleteUtf8Tail(tail)) continue
    if (tryDecodeUtf8(buf.subarray(0, buf.length - strip))) return true
  }
  return false
}

/** 尝试以 fatal UTF-8 解码，成功返回 true */
function tryDecodeUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return true
  } catch {
    return false
  }
}

/**
 * 判断尾部字节是否是合法的不完整 UTF-8 多字节序列（采样截断造成）。
 * 不完整的意思是：lead byte 要求的 continuation 数量 > 实际存在的 continuation 数量。
 * 非法 lead（0xC0/0xC1/0xF5+）、孤立 continuation（0x80-0xBF）均返回 false。
 */
function isIncompleteUtf8Tail(tail: Buffer): boolean {
  const b0 = tail[0]
  const len = tail.length

  // 2-byte sequence lead: 0xC2-0xDF，需要 1 个 continuation（缺 1 个）
  if (len === 1 && b0 >= 0xc2 && b0 <= 0xdf) return true

  // 3-byte sequence lead: 0xE0-0xEF，需要 2 个 continuation
  if (len >= 1 && len <= 2 && b0 >= 0xe0 && b0 <= 0xef) {
    for (let i = 1; i < len; i++) {
      if (tail[i] < 0x80 || tail[i] > 0xbf) return false
    }
    return true
  }

  // 4-byte sequence lead: 0xF0-0xF4，需要 3 个 continuation
  if (len >= 1 && len <= 3 && b0 >= 0xf0 && b0 <= 0xf4) {
    for (let i = 1; i < len; i++) {
      if (tail[i] < 0x80 || tail[i] > 0xbf) return false
    }
    return true
  }

  return false
}

// application/* types that are text-based and should include charset=utf-8
const TEXT_APPLICATION_MIMES = new Set([
  'application/xml',
  'application/javascript',
  'application/typescript',
])

/** 为文本类型 MIME 添加 charset */
function addCharset(mime: string): string {
  const charset = mimeCharset(mime)
  if (charset) return `${mime}; charset=${charset.toLowerCase()}`
  if (mime.startsWith('text/') || TEXT_APPLICATION_MIMES.has(mime)) {
    return `${mime}; charset=utf-8`
  }
  return mime
}

/** 三层 fallback 解析附件 Content-Type */
export function resolveContentType(filename: string, buffer: Buffer): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''

  // Layer 1: Override map（修正 mime-types 的已知错误）
  let mime: string | null = MIME_OVERRIDES[ext] ?? null

  // Layer 2: mime-types 库（1200+ 扩展名）
  if (!mime) {
    mime = mimeLookup(ext) || null
  }

  // Layer 3: 文本检测（兜底未知扩展名）
  if (!mime) {
    mime = isTextBuffer(buffer) ? 'text/plain' : 'application/octet-stream'
  }

  return addCharset(mime)
}
