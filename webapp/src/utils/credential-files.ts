/**
 * 前端 credential 文件编码/校验工具
 *
 * 职责边界（与后端合同一致）：
 * - 前端负责把上传文件 bytes 转成 utf8 文本或规范 base64，提交前归一化 Base64 空白
 * - 后端只校验不修改（Base64 重编码相等 + 大小）
 * - 前端校验只改善体验，后端是最终真值
 */

export const MAX_CREDENTIAL_FILES = 32
export const MAX_CREDENTIAL_FILE_BYTES = 100 * 1024 // 100 KiB

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const utf8Encoder = new TextEncoder()

/** bytes → 标准 base64（分块避免超大数组 spread 栈溢出） */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** 标准 base64 → bytes */
export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return bytes
}

/** 严格 UTF-8 解码：合法返回文本，非法返回 null（不做替换字符） */
export function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return null
  }
}

/** 全局删除所有空白（空格/Tab/换行/CRLF/全角空白等），用于提交前归一化 Base64 */
export function normalizeBase64(content: string): string {
  return content.replace(/\s+/gu, '')
}

/**
 * 估算内容物化后的字节数（前端即时提示用；后端按真实解码字节为准）。
 *
 * - utf8：按 UTF-8 编码字节数
 * - base64：去除空白与尾部 padding 后按 3/4 估算解码字节
 */
export function estimateContentBytes(contentEncoding: 'utf8' | 'base64', content: string): number {
  if (contentEncoding === 'utf8') {
    return utf8Encoder.encode(content).length
  }
  const cleaned = normalizeBase64(content).replace(/=+$/, '')
  return Math.floor((cleaned.length * 3) / 4)
}

/** 编辑器文件项（camelCase 内部结构） */
export interface EditorFileItem {
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
}

/**
 * 构建提交用的完整文件快照（wire camelCase）。
 *
 * base64 内容提交前归一化（全局去空白），与后端"只校验不修改"合同一致。
 */
export function buildFilesPayload(files: EditorFileItem[]): Array<{
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
}> {
  return files.map((f) => ({
    name: f.name,
    content: f.contentEncoding === 'base64' ? normalizeBase64(f.content) : f.content,
    contentEncoding: f.contentEncoding,
  }))
}

/** 文件快照提交前校验：数量上限、重复名（按原样，规范化由 Server 负责）、单文件大小。 */
export function validateFilesForSubmit(files: EditorFileItem[]): string | null {
  if (files.length > MAX_CREDENTIAL_FILES) {
    return `文件数量超过 ${MAX_CREDENTIAL_FILES} 个上限`
  }
  const names = new Set<string>()
  for (const f of files) {
    if (names.has(f.name)) return `文件名 ${f.name} 重复`
    names.add(f.name)
    if (estimateContentBytes(f.contentEncoding, f.content) > MAX_CREDENTIAL_FILE_BYTES) {
      return `文件 ${f.name} 超过 100 KiB 上限`
    }
  }
  return null
}
