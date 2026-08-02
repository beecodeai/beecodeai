/**
 * CLI credential 文件辅助 — 本地文件加载与快照合并
 *
 * 安全边界：文件字节只从本地文件读取（不经过 argv），内容以 utf8 文本或规范 base64
 * 进入 JSON 请求体；加载时校验文件名安全与 100 KiB 上限。
 *
 * update 的 CLI 文件操作为增量语义：内部 get 完整快照后按 name 合并（新增/替换/删除），
 * 再提交完整快照；合并过程在进程内完成，不向终端输出内容。
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { CredentialContentEncoding } from '../utils/credential-files'
import { MAX_CREDENTIAL_FILE_BYTES, validateCredentialFilename } from '../utils/credential-files'

export interface CliFileInput {
  name: string
  content: string
  contentEncoding: CredentialContentEncoding
}

export interface CliFileSnapshotItem {
  name: string
  content: string
  content_encoding: CredentialContentEncoding
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * 从本地文件加载为 credential 文件输入。
 *
 * - name 取 basename（经安全文件名校验）
 * - 能严格 UTF-8 解码 → utf8 模式（保存原始文本）
 * - 否则 → base64 模式（保存原始字节的规范 base64）
 * - 超过 100 KiB 拒绝
 */
export function loadCredentialFile(filePath: string): CliFileInput {
  const bytes = readFileSync(filePath)
  const name = basename(filePath)
  const nameErr = validateCredentialFilename(name)
  if (nameErr) {
    throw new Error(`${filePath}: ${nameErr}`)
  }
  if (bytes.length > MAX_CREDENTIAL_FILE_BYTES) {
    throw new Error(`${filePath}: 文件超过 100 KiB 上限`)
  }
  try {
    const text = utf8Decoder.decode(bytes)
    return { name, content: text, contentEncoding: 'utf8' }
  } catch {
    return { name, content: bytes.toString('base64'), contentEncoding: 'base64' }
  }
}

/**
 * 把 CLI 增量操作合并到完整快照。
 *
 * - deletes 中存在的 name 从结果删除
 * - adds 按 name 替换（存在）或追加（不存在）
 * 返回可提交的完整 files 快照（snake_case wire 结构）。
 */
export function mergeFileSnapshot(
  existing: CliFileSnapshotItem[],
  adds: CliFileInput[],
  deletes: string[],
): CliFileSnapshotItem[] {
  const deleteSet = new Set(deletes)
  const result = existing
    .filter((f) => !deleteSet.has(f.name))
    .map((f) => ({ name: f.name, content: f.content, content_encoding: f.content_encoding }))

  for (const add of adds) {
    const item: CliFileSnapshotItem = {
      name: add.name,
      content: add.content,
      content_encoding: add.contentEncoding,
    }
    const idx = result.findIndex((f) => f.name === add.name)
    if (idx >= 0) result[idx] = item
    else result.push(item)
  }
  return result
}
