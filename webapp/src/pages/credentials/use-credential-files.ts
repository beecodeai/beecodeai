/**
 * useCredentialFiles — 凭据文件编辑状态与提交逻辑
 *
 * - 编辑模式：get 返回完整文件内容，加载为本地编辑项（默认折叠）
 * - 保存：过滤"将删除"项，构建完整文件快照（base64 归一化后提交）
 * - 校验：数量上限、文件名安全、重复名、单文件 100 KiB
 */
import { useCallback, useState } from 'react'
import type { CredentialFileEditorItem } from '@/components/credentials/credential-files-editor'
import type { CredentialDetail } from '@/lib/sdk/modules/credential.js'
import { buildFilesPayload, validateFilesForSubmit } from '@/utils/credential-files'

export function useCredentialFiles() {
  const [files, setFiles] = useState<CredentialFileEditorItem[]>([])

  /** 编辑模式从 get 结果加载已有文件（内容默认折叠） */
  const loadFromDetail = useCallback((detail: CredentialDetail) => {
    setFiles(
      detail.files.map((f) => ({
        key: crypto.randomUUID(),
        id: f.id,
        name: f.name,
        contentEncoding: f.content_encoding,
        content: f.content,
        revealed: false,
        deleted: false,
        isNew: false,
      })),
    )
  }, [])

  const reset = useCallback(() => setFiles([]), [])

  /** 构建提交用的完整文件快照（不含已标记删除项） */
  const toSubmit = () => buildFilesPayload(files.filter((f) => !f.deleted))

  /** 保存前校验，通过返回 null，否则返回错误说明 */
  const validate = (): string | null => validateFilesForSubmit(files.filter((f) => !f.deleted))

  return { files, setFiles, loadFromDetail, reset, toSubmit, validate }
}
