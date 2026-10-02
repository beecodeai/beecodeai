/**
 * useCredentialFiles — 凭证文件编辑状态与提交逻辑
 *
 * - 编辑模式：get 只回文件元数据（contentLoaded=false）；主动 reveal 后 loadRevealed 才有正文
 * - 保存：new/无 id 项走 upsertFiles（新增）；改过的既有项走 upsertFiles（带 id、只带变化字段）；
 *   标记删除的既有项走 removeFiles（id）。未 reveal/未改动项不进提交。
 * - 新建凭证仍用完整快照（buildFilesPayload）
 * - 校验：数量上限、重复名、单文件 100 KiB（规范化由 Server 负责）
 */
import { useCallback, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import type { CredentialFileEditorItem } from '@/components/credentials/credential-files-editor'
import type {
  CredentialDetail,
  CredentialFileUpsert,
  CredentialRevealFile,
} from '@/lib/sdk/modules/credential.js'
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
        originalName: f.name,
        contentEncoding: f.contentEncoding,
        content: '',
        originalContent: '',
        contentLoaded: false,
        revealed: false,
        deleted: false,
        isNew: false,
      })),
    )
  }, [])

  /** reveal 后加载真实文件正文（保留 id，供按 id 增量提交）。 */
  const loadRevealed = useCallback((revealedFiles: CredentialRevealFile[]) => {
    setFiles(
      revealedFiles.map((f) => ({
        key: uuidv4(),
        id: f.id,
        name: f.name,
        originalName: f.name,
        contentEncoding: f.contentEncoding,
        content: f.content,
        originalContent: f.content,
        contentLoaded: true,
        revealed: false,
        deleted: false,
        isNew: false,
      })),
    )
  }, [])

  /** 构建提交用的完整文件快照（新建凭证用；不含已标记删除项） */
  const toSubmit = () => buildFilesPayload(files.filter((f) => !f.deleted))

  /**
   * 编辑既有凭证：只提交变化——新项/无 id 项 upsert；改过的既有项带 id 且只带变化字段；
   * 标记删除且有 id 的进 removeFiles。未改动项不提交。
   */
  const toSubmitOps = (): {
    upsertFiles: CredentialFileUpsert[]
    removeFiles: Array<{ id: number }>
  } => {
    const upsertFiles: CredentialFileUpsert[] = []
    const removeFiles: Array<{ id: number }> = []
    for (const f of files) {
      if (f.deleted) {
        if (f.id !== undefined) removeFiles.push({ id: f.id })
        continue
      }
      if (f.isNew || f.id === undefined) {
        upsertFiles.push({ name: f.name, content: f.content, contentEncoding: f.contentEncoding })
        continue
      }
      const nameChanged = f.name !== f.originalName
      const contentDirty = f.contentLoaded && f.content !== f.originalContent
      if (!nameChanged && !contentDirty) continue
      const item: CredentialFileUpsert = { id: f.id }
      if (nameChanged) item.name = f.name
      if (contentDirty) {
        item.content = f.content
        item.contentEncoding = f.contentEncoding
      }
      upsertFiles.push(item)
    }
    return { upsertFiles, removeFiles }
  }

  /** 保存前校验，通过返回 null，否则返回错误说明 */
  const validate = (): string | null => validateFilesForSubmit(files.filter((f) => !f.deleted))

  return { files, setFiles, loadFromMetadata, loadRevealed, toSubmit, toSubmitOps, validate }
}
