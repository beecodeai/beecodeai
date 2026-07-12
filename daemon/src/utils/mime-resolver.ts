/**
 * MIME 类型解析 — 三层 fallback 策略
 *
 * Layer 1: Override map — 修正 mime-types 库的已知错误（ts/tsx/py）
 * Layer 2: mime-types 库 — IANA/Apache/Nginx 数据库（1200+ 扩展名）
 * Layer 3: null 字节检测 — 文本文件不含 null，二进制基本都有
 *
 * 未知扩展名无 null 字节 → text/plain 可内联打开（浏览器按自身编码兼容渲染）；
 * 有 null 字节 → application/octet-stream + Content-Disposition: attachment 强制下载。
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
 * 只用 null 字节判断——所有文本编码（UTF-8/GBK/Latin-1/Shift-JIS等）
 * 都不含 null 字节，而二进制格式基本都含 null。
 */
export function isTextBuffer(buf: Buffer): boolean {
  return buf.indexOf(0) === -1
}

/** application/* types that are text-based and should include charset=utf-8 */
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

  // Layer 1: Override map
  let mime: string | null = MIME_OVERRIDES[ext] ?? null

  // Layer 2: mime-types 库
  if (!mime) {
    mime = mimeLookup(ext) || null
  }

  // Layer 3: null 字节检测兜底
  if (!mime) {
    mime = isTextBuffer(buffer) ? 'text/plain' : 'application/octet-stream'
  }

  return addCharset(mime)
}
