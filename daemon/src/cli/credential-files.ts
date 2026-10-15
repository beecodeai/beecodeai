/**
 * CLI credential 文件辅助 — 本地文件加载与快照合并
 *
 * 安全边界：文件字节只从本地文件读取（不经过 argv），内容以 utf8 文本或规范 base64
 * 进入 JSON 请求体；加载时只校验 100 KiB 上限，文件名交给 Server 规范化。
 *
 * update 的文件操作是增量语义（upsertFiles / removeFiles），CLI 不做本地规范化与快照合并。
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { CredentialContentEncoding } from '../utils/credential-files'
import { MAX_CREDENTIAL_FILE_BYTES } from '../utils/credential-files'
import { invalidParams } from './runtime'

export interface CliFileInput {
  name: string
  content: string
  contentEncoding: CredentialContentEncoding
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * 从本地文件加载为 credential 文件输入。
 *
 * - name 取 basename（规范化由 Server 负责）
 * - 能严格 UTF-8 解码 → utf8 模式（保存原始文本）
 * - 否则 → base64 模式（保存原始字节的规范 base64）
 * - 超过 100 KiB 拒绝
 */
export function loadCredentialFile(filePath: string): CliFileInput {
  const bytes = readFileSync(filePath)
  const name = basename(filePath)
  if (bytes.length > MAX_CREDENTIAL_FILE_BYTES) {
    throw invalidParams(`${filePath}: 文件超过 100 KiB 上限`)
  }
  try {
    const text = utf8Decoder.decode(bytes)
    return { name, content: text, contentEncoding: 'utf8' }
  } catch {
    return { name, content: bytes.toString('base64'), contentEncoding: 'base64' }
  }
}
