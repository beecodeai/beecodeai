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
  try {
    // stream: true 接受末尾不完整 UTF-8 序列（采样截断），
    // 同时拒绝 overlong/surrogate/孤立 continuation 等非法字节
    new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: true })
    return true
  } catch {
    return false
  }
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
