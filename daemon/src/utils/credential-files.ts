/**
 * Credential 文件内容与文件名校验工具
 *
 * 合同：
 * - 文件名：1–128 ASCII 安全字符，首字符为字母或数字，仅允许字母、数字、点、下划线、连字符
 * - utf8：content 为普通文本，物化时按 UTF-8 编码；大小按 UTF-8 字节计算
 * - base64：content 为无空白、标准 padding 的 RFC 4648 Base64；大小按解码后字节计算
 * - 后端对 base64 只校验不修改：`Buffer.from(content,'base64')` 重编码必须与输入相等
 * - env_text 与单文件均限制 100 KiB（100*1024 bytes），单个 Credential 最多 32 个文件
 */
export const MAX_CREDENTIAL_FILES = 32
export const MAX_CREDENTIAL_FILE_BYTES = 100 * 1024 // 100 KiB
export const MAX_CREDENTIAL_ENV_TEXT_BYTES = 100 * 1024 // 100 KiB

const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export type CredentialContentEncoding = 'utf8' | 'base64'

export interface CredentialFileInput {
  name: string
  content: string
  contentEncoding: CredentialContentEncoding
}

export type CredentialFileValidateResult =
  | { ok: true; sizeBytes: number }
  | { ok: false; error: string }

export type CredentialFilesValidateResult =
  | { ok: true; sizeBytesList: number[] }
  | { ok: false; error: string }

/** 文件名校验：合法返回 null，否则返回错误说明 */
export function validateCredentialFilename(name: string): string | null {
  if (!FILE_NAME_RE.test(name)) {
    return '文件名仅支持 1-128 个字符，首字符为字母或数字，仅允许字母、数字、点、下划线和连字符'
  }
  return null
}

/**
 * 严格 base64 解码。
 *
 * 只接受无空白、标准字符集、正确 padding 长度的 RFC 4648 Base64（含合法空串）。
 * 含空白/base64url/错误 padding/非法字符时返回 null；解码结果不修改调用方内容。
 */
export function decodeBase64Strict(content: string): Buffer | null {
  const bytes = Buffer.from(content, 'base64')
  if (bytes.toString('base64') !== content) return null
  return bytes
}

/** 单文件校验：返回最终物化字节数（sizeBytes）或错误说明 */
export function validateCredentialFile(file: CredentialFileInput): CredentialFileValidateResult {
  const nameErr = validateCredentialFilename(file.name)
  if (nameErr) return { ok: false, error: `文件 ${file.name}: ${nameErr}` }

  if (file.contentEncoding === 'utf8') {
    const sizeBytes = Buffer.byteLength(file.content, 'utf8')
    if (sizeBytes > MAX_CREDENTIAL_FILE_BYTES) {
      return { ok: false, error: `文件 ${file.name} 超过 100 KiB 上限` }
    }
    return { ok: true, sizeBytes }
  }

  if (file.contentEncoding === 'base64') {
    const bytes = decodeBase64Strict(file.content)
    if (bytes === null) {
      return { ok: false, error: `文件 ${file.name} Base64 格式无效` }
    }
    if (bytes.length > MAX_CREDENTIAL_FILE_BYTES) {
      return { ok: false, error: `文件 ${file.name} 超过 100 KiB 上限` }
    }
    return { ok: true, sizeBytes: bytes.length }
  }

  return { ok: false, error: `文件 ${file.name} contentEncoding 无效` }
}

/** env_text 校验：返回 UTF-8 字节数或错误说明 */
export function validateCredentialEnvText(envText: string): CredentialFileValidateResult {
  const sizeBytes = Buffer.byteLength(envText, 'utf8')
  if (sizeBytes > MAX_CREDENTIAL_ENV_TEXT_BYTES) {
    return { ok: false, error: 'env_text 超过 100 KiB 上限' }
  }
  return { ok: true, sizeBytes }
}

/** 文件快照级校验：数量上限、重复文件名、逐文件校验 */
export function validateCredentialFiles(
  files: CredentialFileInput[],
): CredentialFilesValidateResult {
  if (files.length > MAX_CREDENTIAL_FILES) {
    return { ok: false, error: `文件数量超过 ${MAX_CREDENTIAL_FILES} 个上限` }
  }
  const seen = new Set<string>()
  const sizeBytesList: number[] = []
  for (const file of files) {
    if (seen.has(file.name)) {
      return { ok: false, error: `文件名 ${file.name} 重复` }
    }
    seen.add(file.name)
    const result = validateCredentialFile(file)
    if (!result.ok) return result
    sizeBytesList.push(result.sizeBytes)
  }
  return { ok: true, sizeBytesList }
}
