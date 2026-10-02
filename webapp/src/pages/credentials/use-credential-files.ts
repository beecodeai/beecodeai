/**
 * useCredentialFiles — 凭证文件编辑状态与提交逻辑
 *
 * - 编辑模式：get 只回文件元数据（contentLoaded=false）；主动 reveal 后 loadRevealed 才有正文
 * - 保存：过滤"将删除"项，构建完整文件快照（base64 归一化后提交）
 * - 校验：数量上限、文件名安全、重复名、单文件 100 KiB
 */
import { useCallback, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import type { CredentialFileEditorItem } from '@/components/credentials/credential-files-editor'
import type { CredentialDetail, CredentialRevealFile } from '@/lib/sdk/modules/credential.js'
import { buildFilesPayload, validateFilesForSubmit } from '@/utils/credential-files'

export function useCredentialFiles() {
  const [files, setFiles] = useState<CredentialFileEditorItem[]>([])

  /** get 只回元数据：加载为只读占位项，await reveal 后才有正文。 */
  const loadFromMetadata = useCallback((detail: CredentialDetail) => {
    setFiles(
      detail.files.map((f) => ({
        key: uuidv4(),
        id: f.id,
        name: f.name,
        contentEncoding: f.contentEncoding,
        content: '',
        contentLoaded: false,
        revealed: false,
        deleted: false,
        isNew: false,
      })),
    )
  }, [])

  /** reveal 后加载真实文件正文。 */
  const loadRevealed = useCallback((revealedFiles: CredentialRevealFile[]) => {
    setFiles(
      revealedFiles.map((f) => ({
        key: uuidv4(),
        name: f.name,
        contentEncoding: f.contentEncoding,
        content: f.content,
        contentLoaded: true,
        revealed: false,
        deleted: false,
        isNew: false,
      })),
    )
  }, [])

  /** 构建提交用的完整文件快照（不含已标记删除项） */
  const toSubmit = () => buildFilesPayload(files.filter((f) => !f.deleted))

  /** 保存前校验，通过返回 null，否则返回错误说明 */
  const validate = (): string | null => validateFilesForSubmit(files.filter((f) => !f.deleted))

  return { files, setFiles, loadFromMetadata, loadRevealed, toSubmit, validate }
}
