/**
 * MIME 类型解析 — 三层 fallback 策略
 *
 * Layer 1: Override map — 修正 mime-types 库的已知错误（ts/tsx/py）
 * Layer 2: mime-types 库 — IANA/Apache/Nginx 数据库（1200+ 扩展名）
 * Layer 3: 宽松文本检测 — null 字节 + BOM 检测，兜底未知扩展名
 *
 * Layer 3 返回 text/plain 不带 charset，由浏览器/客户端自行决定编码；
 * 已知类型（Layer 1/2）保留 charset 语义。
 */

import { charset as mimeCharset, lookup as mimeLookup } from 'mime-types'

/** Override extensions where mime-types library returns wrong or no value */
const MIME_OVERRIDES: Record<string, string> = {
  ts: 'text/javascript',
  tsx: 'text/javascript',
  py: 'text/x-python',
}

/**
 * 检测 buffer 是否为文本内容。
 * - UTF-16 BOM（字节序标记）→ 文本
 * - 无 null 字节 → 文本（适用 UTF-8/GBK/Latin-1/Shift-JIS 等所有不含 null 的编码）
 */
export function isTextBuffer(buf: Buffer): boolean {
  if (buf.length >= 2) {
    // UTF-16LE BOM: FF FE
    if (buf[0] === 0xff && buf[1] === 0xfe) return true
    // UTF-16BE BOM: FE FF
    if (buf[0] === 0xfe && buf[1] === 0xff) return true
  }
  return buf.indexOf(0) === -1
}

/** application/* types that are text-based and should include charset=utf-8 */
const TEXT_APPLICATION_MIMES = new Set([
  'application/xml',
  'application/javascript',
  'application/typescript',
])

/** 为已知文本类型 MIME 添加 charset */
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

  // Layer 1: Override map
  let mime: string | null = MIME_OVERRIDES[ext] ?? null

  // Layer 2: mime-types 库
  if (!mime) {
    mime = mimeLookup(ext) || null
  }

  // Layer 1/2 命中 → 加 charset
  if (mime) return addCharset(mime)

  // Layer 3: 宽松文本检测兜底
  // text/plain 不带 charset=utf-8，让浏览器按编码兼容/嗅探渲染
  return isTextBuffer(buffer) ? 'text/plain' : 'application/octet-stream'
}
