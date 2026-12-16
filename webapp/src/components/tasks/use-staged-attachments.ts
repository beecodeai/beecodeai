/**
 * 暂存附件条（attachments prop）的维护。
 *
 * 图片 / 文件已经走内联附件，这条通道现在只剩任务评论输入区的「临时凭证」：
 * 所以这里的动作只有删除暂存项、追加一个临时凭证（选文件 / 粘贴内容）。
 */
import { useCallback, useRef } from 'react'
import { toast } from 'sonner'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files'
import { MAX_IMAGE_PREVIEW_BYTES, readImagePreview } from './attachment-utils.js'
import { PASTE_CREDENTIAL_NAME } from './temporary-credential-form.js'

export interface StagedAttachmentsOptions {
  taskId?: number
  disabled: boolean
  attachments: TaskDraftAttachment[]
  onAttachmentsChange?: (attachments: TaskDraftAttachment[]) => void
}

export function useStagedAttachments({
  taskId,
  disabled,
  attachments,
  onAttachmentsChange,
}: StagedAttachmentsOptions) {
  const attachmentsRef = useRef(attachments)
  const nextUploadIdRef = useRef(0)

  // Keep ref in sync
  attachmentsRef.current = attachments

  const removeStaged = useCallback(
    (id: string) => {
      onAttachmentsChange?.(attachmentsRef.current.filter((att) => att.id !== id))
    },
    [onAttachmentsChange],
  )

  const appendStaged = useCallback(
    (staged: TaskDraftAttachment) => {
      const nextAttachments = [...attachmentsRef.current, staged]
      attachmentsRef.current = nextAttachments
      onAttachmentsChange?.(nextAttachments)
    },
    [onAttachmentsChange],
  )

  const handleTemporaryCredentialChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file || disabled) return
      if (!taskId) {
        toast.error('请先创建任务，再上传临时凭证')
        return
      }
      if (file.size > MAX_CREDENTIAL_FILE_BYTES) {
        toast.error(`${file.name}: 文件超过 100 KiB 上限`)
        return
      }
      const isImage = file.type.startsWith('image/') && file.size <= MAX_IMAGE_PREVIEW_BYTES
      const previewData = isImage ? await readImagePreview(file) : ''
      appendStaged({
        id: `temporary-credential-${Date.now()}-${nextUploadIdRef.current++}`,
        name: file.name,
        previewData,
        type: isImage ? 'image' : 'file',
        size: file.size,
        status: 'staged-temporary-credential',
        file,
      })
    },
    [appendStaged, disabled, taskId],
  )

  const handleTemporaryCredentialPaste = useCallback(
    (content: string) => {
      if (disabled) return
      if (!taskId) {
        toast.error('请先创建任务，再上传临时凭证')
        return
      }
      appendStaged({
        id: `temporary-credential-${Date.now()}-${nextUploadIdRef.current++}`,
        name: PASTE_CREDENTIAL_NAME,
        previewData: '',
        type: 'file',
        size: new TextEncoder().encode(content).length,
        status: 'staged-temporary-credential',
        text: content,
      })
    },
    [appendStaged, disabled, taskId],
  )

  /** 选中模型配置：先暂存，发送评论时才由服务端生成任务临时凭证。 */
  const handleModelProviderSelect = useCallback(
    (provider: { id: number; name: string }) => {
      if (disabled) return
      if (!taskId) {
        toast.error('请先创建任务，再引用模型配置')
        return
      }
      appendStaged({
        id: `temporary-credential-${Date.now()}-${nextUploadIdRef.current++}`,
        name: provider.name,
        previewData: '',
        type: 'file',
        status: 'staged-temporary-credential',
        modelProviderId: provider.id,
      })
    },
    [appendStaged, disabled, taskId],
  )

  return {
    removeStaged,
    handleTemporaryCredentialChange,
    handleTemporaryCredentialPaste,
    handleModelProviderSelect,
  }
}
