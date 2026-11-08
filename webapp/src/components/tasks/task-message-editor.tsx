/**
 * TaskMessageEditor — 共享输入编辑器/附件组件
 *
 * 从 task-input-bar 提取，被任务详情页和创建/编辑表单页复用。
 *
 * 功能：
 * - MentionEditor (TipTap) 带 @mention 品类过滤
 * - 图片/文件上传按钮 + 隐藏 input
 * - 附件预览区（图片缩略图 + 文件类型图标，可删除）
 * - 拖放上传 / 粘贴图片上传
 * - 凭证 Picker（自包含）
 * - children slot 用于右侧操作按钮（如 Send）
 */

import { ImagePlus, KeyRound, Library, Loader2, Paperclip, RefreshCw, X } from 'lucide-react'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types.js'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { RepoPicker } from '@/components/repo-picker.js'
import { getFileIcon, truncateName } from '@/components/tasks/attachment-utils.js'
import type {
  InlineAttachmentActions,
  InlineAttachmentPreviewItem,
} from '@/components/tasks/inline-attachment-extensions.js'
import {
  PASTE_CREDENTIAL_NAME,
  TemporaryCredentialForm,
} from '@/components/tasks/temporary-credential-form.js'
import type { RepoListResponse } from '@/lib/schemas/repos-api.js'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from '@/lib/sdk/modules/attachment.js'
import { getClient } from '@/services/agent-client.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files'
import { openFileRef } from '@/utils/open-file-ref'
import { useCredentialCandidates } from './use-credential-candidates.js'

export interface TaskMessageEditorRef {
  /** Insert an agent mention chip at the current cursor position */
  insertMention: (agentId: number, label?: string) => void
  /** Insert a human member mention chip at the current cursor position */
  insertUserMention: (userId: number, label?: string) => void
  consumeMentionTrigger: () => void
  focus: () => void
}

interface UploadingAttachment {
  id: number
  name: string
  previewData: string
  type: 'image' | 'file'
  size: number
  loaded: number
}

interface FailedUploadAttachment {
  id: number
  file: File
}

const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024

function formatUploadBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readImagePreview(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => resolve('')
    reader.readAsDataURL(file)
  })
}

export interface TaskMessageEditorProps {
  /** Editor text content */
  text: string
  /** Called when editor content changes */
  onTextChange: (text: string) => void
  /** Editor placeholder */
  placeholder?: string
  /** Task that owns uploaded attachments */
  taskId?: number
  /** Enable the Task-detail-only temporary credential upload action. */
  allowTemporaryCredentials?: boolean
  /** Current attachments */
  attachments: TaskDraftAttachment[]
  /** Called when attachments change (functional-safe: always use ref internally) */
  onAttachmentsChange: (attachments: TaskDraftAttachment[]) => void
  /** Disable editor and buttons */
  disabled?: boolean
  /** Restrict mention categories. undefined = allow all. */
  allowedCategories?: ('agent' | 'credential' | 'repo' | 'user')[]
  /** Current task's repo ID — used to gray out in picker */
  repoId?: number
  /** Current task's team ID — derives default auto credentials */
  teamId?: number
  /** Rendered on the right side of the action bar (e.g., Send button) */
  children?: React.ReactNode
  /** Called when user types @ in the editor (for Agent picker trigger) */
  onTriggerMention?: () => void
  /** Called when uploading state changes (for parent to disable send/submit) */
  onUploadingChange?: (uploading: boolean) => void
  /** Creation forms also block submit while a failed upload is awaiting retry. */
  blockOnFailedUpload?: boolean
  /** Task-specific Mod-Enter action for the embedded MentionEditor. */
  onSubmitShortcut?: () => void
  /** Rendered directly below the attachment preview strip (e.g., staged agent-op chips) */
  belowAttachments?: React.ReactNode
  /** 图片 / 文件上传后直接插进正文（任务评论输入区用）。默认 false = 现有附件条 */
  inlineAttachments?: boolean
  /** 点内联项时打开预览（任务详情页传入现有 handlePreviewRequest） */
  onAttachmentPreview?: AttachmentPreviewRequestHandler
}

export const TaskMessageEditor = forwardRef<TaskMessageEditorRef, TaskMessageEditorProps>(
  function TaskMessageEditor(
    {
      text,
      onTextChange,
      placeholder = '输入评论...',
      taskId,
      allowTemporaryCredentials = false,
      attachments,
      onAttachmentsChange,
      disabled = false,
      allowedCategories,
      repoId,
      teamId,
      children,
      onTriggerMention,
      onUploadingChange,
      blockOnFailedUpload = false,
      onSubmitShortcut,
      belowAttachments,
      inlineAttachments = false,
      onAttachmentPreview,
    },
    ref,
  ) {
    const imageInputRef = useRef<HTMLInputElement>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const temporaryCredentialInputRef = useRef<HTMLInputElement>(null)
    const editorRef = useRef<MentionEditorRef>(null)
    const attachmentsRef = useRef(attachments)
    const nextUploadIdRef = useRef(0)
    const retryingRef = useRef(false)
    const uploadControllersRef = useRef(new Map<number, AbortController>())

    // Keep ref in sync
    attachmentsRef.current = attachments

    const [uploadingAttachments, setUploadingAttachments] = useState<UploadingAttachment[]>([])
    const [failedUploads, setFailedUploads] = useState<FailedUploadAttachment[]>([])

    // ── 内联附件：上传状态机（inlineAttachments 时走这条，附件条那条不动）──
    const inlineActionsRef = useRef<InlineAttachmentActions | null>(null)
    const inlineFilesRef = useRef(new Map<string, File>())
    const inlineControllersRef = useRef(new Map<string, AbortController>())
    const inlineActiveRef = useRef(new Set<string>())
    const inlineFailedRef = useRef(new Set<string>())
    const inlineProgressRef = useRef(new Map<string, number>())
    const inlineKeyRef = useRef(0)
    const [inlineCounts, setInlineCounts] = useState({ uploading: 0, failed: 0 })

    const syncInlineCounts = useCallback(() => {
      setInlineCounts({
        uploading: inlineActiveRef.current.size,
        failed: inlineFailedRef.current.size,
      })
    }, [])

    // 在途上传 = 仍有占位附件；支持多个上传批次并行（随时追加）
    const uploading = uploadingAttachments.length > 0

    useEffect(() => {
      const blocked = inlineAttachments
        ? inlineCounts.uploading > 0 || inlineCounts.failed > 0
        : uploading || (blockOnFailedUpload && failedUploads.length > 0)
      onUploadingChange?.(blocked)
    }, [
      blockOnFailedUpload,
      failedUploads.length,
      inlineAttachments,
      inlineCounts.failed,
      inlineCounts.uploading,
      onUploadingChange,
      uploading,
    ])
    const [credentialPickerOpen, setCredentialPickerOpen] = useState(false)

    // ── Drag state ──
    const [isDragging, setIsDragging] = useState(false)
    const dragCounterRef = useRef(0)

    // 候选 = 本人个人凭证 + 所有可见团队凭证（未冻结、未删除）；teamId 只用于推导默认自动集合。
    // task 作用域临时凭证不进 picker，只从「临时」tab 添加。
    // 过滤/排序与取数统一在 useCredentialCandidates + credential-store（唯一实现）。
    const credentialCandidates = useCredentialCandidates(
      teamId ?? null,
      allowedCategories === undefined || allowedCategories.includes('credential'),
    )

    // ── Repo Picker ──

    const [repoPickerOpen, setRepoPickerOpen] = useState(false)
    const [repos, setRepos] = useState<RepoListResponse[]>([])

    // Fetch repos (unconditional like credential; allowedCategories only
    // controls whether mentions are rendered as chips vs plain text)
    useEffect(() => {
      const client = getClient()
      if (!client) return
      client.repo
        .list()
        .then(setRepos)
        .catch(() => {
          // Ignore errors
        })
    }, [])

    // ── Upload ──

    const uploadFiles = useCallback(
      async (files: File[]) => {
        if (files.length === 0) return
        const client = getClient()
        if (!client) {
          toast.error('上传服务未就绪，请稍后重试')
          return
        }

        const oversized = files.filter((file) => file.size > ATTACHMENT_MAX_BYTES)
        if (oversized.length > 0) {
          toast.error(
            oversized.length === 1
              ? `${oversized[0].name}: ${attachmentTooLargeMessage()}`
              : `${oversized.length} 个文件超过 25 MiB 上限`,
          )
          files = files.filter((file) => file.size <= ATTACHMENT_MAX_BYTES)
          if (files.length === 0) return
        }

        const pendingAttachments = files.map((file) => ({
          id: nextUploadIdRef.current++,
          name: file.name,
          previewData: '',
          type:
            file.type.startsWith('image/') && file.size <= MAX_IMAGE_PREVIEW_BYTES
              ? ('image' as const)
              : ('file' as const),
          size: file.size,
          loaded: 0,
        }))
        const failedNames: string[] = []

        setUploadingAttachments((current) => [...current, ...pendingAttachments])

        await Promise.all(
          files.map(async (file, index) => {
            const pendingAttachment = pendingAttachments[index]
            const previewData =
              pendingAttachment.type === 'image'
                ? readImagePreview(file).then((preview) => {
                    setUploadingAttachments((current) =>
                      current.map((attachment) =>
                        attachment.id === pendingAttachment.id
                          ? { ...attachment, previewData: preview }
                          : attachment,
                      ),
                    )
                    return preview
                  })
                : Promise.resolve('')
            const controller = new AbortController()
            uploadControllersRef.current.set(pendingAttachment.id, controller)
            try {
              const [result, resolvedPreviewData] = await Promise.all([
                client.attachment.upload({
                  ...(taskId ? { taskId } : {}),
                  file,
                  signal: controller.signal,
                  onProgress: (loaded) => {
                    setUploadingAttachments((current) =>
                      current.map((attachment) =>
                        attachment.id === pendingAttachment.id
                          ? { ...attachment, loaded }
                          : attachment,
                      ),
                    )
                  },
                }),
                previewData,
              ])
              const completedAttachment: TaskDraftAttachment = {
                id: result.id,
                contentRef: result.attachmentRef,
                name: result.filename,
                previewData: resolvedPreviewData,
                type: pendingAttachment.type,
                size: result.sizeBytes,
                status: 'ready',
              }
              const nextAttachments = [...attachmentsRef.current, completedAttachment]
              attachmentsRef.current = nextAttachments
              onAttachmentsChange(nextAttachments)
              setUploadingAttachments((current) =>
                current.filter((attachment) => attachment.id !== pendingAttachment.id),
              )
            } catch (err) {
              // 只读账号的上传由全局弹窗提示：不留失败占位、不再叠「上传失败」toast。
              if (
                (err as { code?: string }).code !== 'ReadOnlyAccount' &&
                !controller.signal.aborted
              ) {
                console.error('[TaskMessageEditor] Upload failed:', err)
                failedNames.push(file.name)
                setFailedUploads((current) => [...current, { id: pendingAttachment.id, file }])
              }
              setUploadingAttachments((current) =>
                current.filter((attachment) => attachment.id !== pendingAttachment.id),
              )
            } finally {
              uploadControllersRef.current.delete(pendingAttachment.id)
            }
          }),
        )

        if (failedNames.length > 0) {
          toast.error(
            failedNames.length === 1
              ? `${failedNames[0]} 上传失败`
              : `${failedNames.length} 个文件上传失败`,
          )
        }
      },
      [onAttachmentsChange, taskId],
    )

    const cancelUpload = useCallback((id: number) => {
      uploadControllersRef.current.get(id)?.abort()
      uploadControllersRef.current.delete(id)
      setUploadingAttachments((current) => current.filter((attachment) => attachment.id !== id))
    }, [])

    const uploadInlineOne = useCallback(
      async (key: string) => {
        const file = inlineFilesRef.current.get(key)
        const client = getClient()
        if (!file || !client) return
        // 重入保护：同一 key 只允许一个在途请求
        if (inlineControllersRef.current.has(key)) return
        const controller = new AbortController()
        inlineControllersRef.current.set(key, controller)
        inlineActiveRef.current.add(key)
        inlineProgressRef.current.set(key, -1)
        syncInlineCounts()
        try {
          const result = await client.attachment.upload({
            ...(taskId ? { taskId } : {}),
            file,
            signal: controller.signal,
            onProgress: (loaded, total) => {
              const percent = total > 0 ? Math.floor((loaded / total) * 100) : 0
              // 进度只按 1% 变一次，别每来一个 progress 事件就写一次节点
              if (inlineProgressRef.current.get(key) === percent) return
              inlineProgressRef.current.set(key, percent)
              editorRef.current?.updateAttachment(key, { progress: percent })
            },
          })
          inlineFailedRef.current.delete(key)
          editorRef.current?.updateAttachment(key, {
            status: 'ready',
            src: result.attachmentRef,
            progress: 100,
          })
        } catch (err) {
          // 只读账号的上传由全局弹窗提示，这边不留失败节点
          if ((err as { code?: string }).code !== 'ReadOnlyAccount' && !controller.signal.aborted) {
            console.error('[TaskMessageEditor] Inline upload failed:', err)
            editorRef.current?.updateAttachment(key, { status: 'failed' })
            inlineFailedRef.current.add(key)
            toast.error(`${file.name} 上传失败`)
          }
        } finally {
          inlineControllersRef.current.delete(key)
          inlineActiveRef.current.delete(key)
          inlineProgressRef.current.delete(key)
          syncInlineCounts()
        }
      },
      [syncInlineCounts, taskId],
    )

    const uploadInline = useCallback(
      async (files: File[]) => {
        if (files.length === 0) return
        if (!getClient()) {
          toast.error('上传服务未就绪，请稍后重试')
          return
        }
        const oversized = files.filter((file) => file.size > ATTACHMENT_MAX_BYTES)
        if (oversized.length > 0) {
          toast.error(
            oversized.length === 1
              ? `${oversized[0].name}: ${attachmentTooLargeMessage()}`
              : `${oversized.length} 个文件超过 25 MiB 上限`,
          )
        }
        const accepted = files.filter((file) => file.size <= ATTACHMENT_MAX_BYTES)
        if (accepted.length === 0) return

        const items = accepted.map((file) => {
          const key = `inline-${Date.now()}-${inlineKeyRef.current++}`
          inlineFilesRef.current.set(key, file)
          const isImage = file.type.startsWith('image/') && file.size <= MAX_IMAGE_PREVIEW_BYTES
          return { key, name: file.name, type: isImage ? ('image' as const) : ('file' as const) }
        })

        // 先登记成「在上传中」，再插占位：
        // 对账插件在插入那次事务里就会检查「uploading 但上传表没有 → 标失败」，
        // 顺序反了会把刚开始传的项立刻标成失败。
        const editor = editorRef.current
        if (!editor) {
          for (const item of items) inlineFilesRef.current.delete(item.key)
          toast.error('输入区未就绪，请稍后重试')
          return
        }
        for (const item of items) inlineActiveRef.current.add(item.key)
        syncInlineCounts()

        editor.insertAttachmentPlaceholders(items)
        // 小图先挂本地缩略图，不等上传完成
        for (const item of items) {
          if (item.type !== 'image') continue
          const file = inlineFilesRef.current.get(item.key)
          if (!file) continue
          void readImagePreview(file).then((preview) => {
            if (preview) editorRef.current?.updateAttachment(item.key, { preview })
          })
        }
        await Promise.all(items.map((item) => uploadInlineOne(item.key)))
      },
      [syncInlineCounts, uploadInlineOne],
    )

    useEffect(
      () => () => {
        for (const controller of uploadControllersRef.current.values()) controller.abort()
        uploadControllersRef.current.clear()
        // 内联上传同理：离开页面就中止，别让请求挂着、File 一直留在内存里
        for (const controller of inlineControllersRef.current.values()) controller.abort()
        inlineControllersRef.current.clear()
        inlineActiveRef.current.clear()
      },
      [],
    )

    const retryUpload = useCallback(
      async (failed: FailedUploadAttachment) => {
        if (retryingRef.current) return
        retryingRef.current = true
        setFailedUploads((current) => current.filter((item) => item.id !== failed.id))
        try {
          await uploadFiles([failed.file])
        } finally {
          retryingRef.current = false
        }
      },
      [uploadFiles],
    )

    const handlePickImage = useCallback(() => {
      imageInputRef.current?.click()
    }, [])

    const handlePickFile = useCallback(() => {
      fileInputRef.current?.click()
    }, [])

    const addFiles = useCallback(
      async (files: File[]) => {
        if (inlineAttachments) {
          await uploadInline(files)
          return
        }
        await uploadFiles(files)
      },
      [inlineAttachments, uploadFiles, uploadInline],
    )

    const handleImageChange = useCallback(
      async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files
        if (disabled || !files || files.length === 0) return

        try {
          await addFiles(Array.from(files))
        } finally {
          if (imageInputRef.current) {
            imageInputRef.current.value = ''
          }
        }
      },
      [addFiles, disabled],
    )

    const handleFileChange = useCallback(
      async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files
        if (disabled || !files || files.length === 0) return

        try {
          await addFiles(Array.from(files))
        } finally {
          if (fileInputRef.current) {
            fileInputRef.current.value = ''
          }
        }
      },
      [addFiles, disabled],
    )

    const handleRemoveAttachment = useCallback(
      (id: string) => {
        onAttachmentsChange(attachmentsRef.current.filter((att) => att.id !== id))
      },
      [onAttachmentsChange],
    )

    const appendStaged = useCallback(
      (staged: TaskDraftAttachment) => {
        const nextAttachments = [...attachmentsRef.current, staged]
        attachmentsRef.current = nextAttachments
        onAttachmentsChange(nextAttachments)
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

    // ── Paste ──

    const handlePaste = useCallback(
      async (e: React.ClipboardEvent) => {
        if (disabled) return

        const items = e.clipboardData?.items
        if (!items) return

        const imageFiles: File[] = []
        for (const item of Array.from(items)) {
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile()
            if (file) imageFiles.push(file)
          }
        }

        if (imageFiles.length === 0) return

        e.preventDefault()
        await addFiles(imageFiles)
      },
      [addFiles, disabled],
    )

    // ── Drag & Drop ──

    const handleDragOver = useCallback((e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
    }, [])

    const handleDragEnter = useCallback(
      (e: React.DragEvent) => {
        e.preventDefault()
        e.stopPropagation()
        dragCounterRef.current++
        if (!disabled && e.dataTransfer?.types.includes('Files')) {
          setIsDragging(true)
        }
      },
      [disabled],
    )

    const handleDragLeave = useCallback((e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      dragCounterRef.current--
      if (dragCounterRef.current <= 0) {
        dragCounterRef.current = 0
        setIsDragging(false)
      }
    }, [])

    const handleDrop = useCallback(
      async (e: React.DragEvent) => {
        e.preventDefault()
        e.stopPropagation()
        setIsDragging(false)
        dragCounterRef.current = 0

        if (disabled) return

        const files = e.dataTransfer?.files
        if (!files || files.length === 0) return

        await addFiles(Array.from(files))
      },
      [addFiles, disabled],
    )

    // ── Credential Picker ──
    // 候选（团队凭证在前、个人在后，带归属标签）统一由 useCredentialCandidates 从 store 派生。

    const handleCredentialPick = useCallback((item: PickerItem) => {
      if (typeof item.id === 'number')
        editorRef.current?.insertCredentialMention(item.id, item.label)
    }, [])

    // ── Repo Picker ──

    const handleRepoPick = useCallback(
      (id: number | null) => {
        if (id === null) return
        const repo = repos.find((item) => item.id === id)
        editorRef.current?.insertRepoMention(id, repo?.name ?? '')
      },
      [repos],
    )

    // Expose insertMention for parent (task-input-bar Agent picker)
    // 内联状态下，节点视图通过这个稳定 ref 回调到上传状态机
    inlineActionsRef.current = {
      onPreview: (item: InlineAttachmentPreviewItem) => {
        if (item.type === 'image') {
          onAttachmentPreview?.({
            kind: 'image',
            url: item.url ?? item.src,
            attachmentSrc: item.src,
            filename: item.name,
            alt: item.name,
          })
          return
        }
        openFileRef({
          attachmentSrc: item.src,
          linkText: item.name,
          onPreviewRequest: onAttachmentPreview,
        })
      },
      onRetry: (key: string) => {
        const file = inlineFilesRef.current.get(key)
        if (!file) {
          // 撤销删节点时 File 一起清了：给明确结果，节点视图会把它删掉
          toast.error('文件已不在，请重新添加')
          return false
        }
        // 已在传就忽略连点，避免并发多次上传
        if (inlineActiveRef.current.has(key)) return true
        // 先登记成「上传中」，再把节点切回上传态：
        // 顺序反了会被对账插件判定成「对不上上传表」，立刻标回失败。
        inlineActiveRef.current.add(key)
        syncInlineCounts()
        editorRef.current?.updateAttachment(key, { status: 'uploading', progress: 0 })
        void uploadInlineOne(key)
        return true
      },
      onRemoved: (key: string) => {
        inlineControllersRef.current.get(key)?.abort()
        inlineControllersRef.current.delete(key)
        inlineFilesRef.current.delete(key)
        inlineActiveRef.current.delete(key)
        inlineFailedRef.current.delete(key)
        inlineProgressRef.current.delete(key)
        syncInlineCounts()
      },
      isLiveUpload: (key: string) => inlineActiveRef.current.has(key),
    }

    useImperativeHandle(ref, () => ({
      insertMention: (agentId: number, label?: string) => {
        editorRef.current?.insertMention(agentId, label)
      },
      insertUserMention: (userId: number, label?: string) => {
        editorRef.current?.insertUserMention(userId, label)
      },
      consumeMentionTrigger: () => {
        editorRef.current?.consumeMentionTrigger?.()
      },
      focus: () => {
        editorRef.current?.focus()
      },
    }))

    // ── Rendering ──

    const hasAttachments =
      attachments.length > 0 || uploadingAttachments.length > 0 || failedUploads.length > 0

    return (
      <div
        className="relative"
        data-testid="task-message-editor-container"
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drag overlay */}
        {isDragging && (
          <div className="absolute inset-0 z-50 rounded-xl border-2 border-primary border-dashed bg-primary/10 flex items-center justify-center gap-2 pointer-events-none">
            <span className="text-[15px] font-medium text-primary">释放以添加图片或文件</span>
          </div>
        )}

        {/* Hidden file inputs */}
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={handleImageChange}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileChange}
        />
        <input
          ref={temporaryCredentialInputRef}
          data-testid="temporary-credential-input"
          type="file"
          className="hidden"
          onChange={handleTemporaryCredentialChange}
        />

        {/* Attachment preview strip */}
        {hasAttachments && (
          <div className="flex items-center gap-2 px-1 pt-2 pb-1 overflow-x-auto">
            {attachments.map((att) =>
              att.type === 'image' && att.previewData ? (
                <div key={att.id} className="relative shrink-0 group">
                  <img
                    src={att.previewData}
                    alt={att.name}
                    className="w-16 h-16 object-cover rounded-xl border border-[#F0F0F0]"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveAttachment(att.id)}
                    disabled={disabled}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm disabled:opacity-50"
                  >
                    <X size={10} />
                  </button>
                  {att.status === 'staged-temporary-credential' && (
                    <span className="absolute bottom-0 left-0 flex items-center rounded-tr bg-white/90 px-1">
                      <KeyRound
                        size={12}
                        role="img"
                        aria-label="临时凭证"
                        className="text-[#666]"
                      />
                    </span>
                  )}
                </div>
              ) : (
                <div key={att.id} className="relative shrink-0 group">
                  <div className="w-16 h-16 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8] flex flex-col items-center justify-center gap-0.5 overflow-hidden">
                    {(() => {
                      const Icon = getFileIcon(att.name)
                      return <Icon size={22} className="text-[#999]" />
                    })()}
                    <span className="text-[10px] text-[#666] leading-tight px-1 text-center truncate w-full">
                      {truncateName(
                        att.name,
                        att.status === 'staged-temporary-credential' ? 10 : 6,
                      )}
                    </span>
                    {att.size !== undefined && (
                      <span className="text-[9px] text-[#888]">{formatUploadBytes(att.size)}</span>
                    )}
                    {att.status === 'staged-temporary-credential' && (
                      <KeyRound
                        size={12}
                        role="img"
                        aria-label="临时凭证"
                        className="text-[#666]"
                      />
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemoveAttachment(att.id)}
                    disabled={disabled}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm disabled:opacity-50"
                  >
                    <X size={10} />
                  </button>
                </div>
              ),
            )}
            {uploadingAttachments.map((att) =>
              att.type === 'image' ? (
                <div key={att.id} className="relative shrink-0">
                  {att.previewData ? (
                    <img
                      src={att.previewData}
                      alt={att.name}
                      className="w-16 h-16 object-cover rounded-xl border border-[#F0F0F0]"
                    />
                  ) : (
                    <div className="w-16 h-16 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8]" />
                  )}
                  <div className="absolute inset-0 rounded-xl bg-black/35 flex items-center justify-center">
                    <Loader2 size={20} className="text-white animate-spin" />
                  </div>
                  <span className="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[9px] text-center">
                    {formatUploadBytes(att.loaded)}/{formatUploadBytes(att.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => cancelUpload(att.id)}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm"
                    title={`取消上传 ${att.name}`}
                  >
                    <X size={10} />
                  </button>
                </div>
              ) : (
                <div key={att.id} className="relative shrink-0">
                  <div className="w-16 h-16 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8] flex flex-col items-center justify-center gap-0.5 overflow-hidden">
                    {(() => {
                      const Icon = getFileIcon(att.name)
                      return <Icon size={22} className="text-[#999]" />
                    })()}
                    <span className="text-[10px] text-[#666] leading-tight px-1 text-center truncate w-full">
                      {truncateName(att.name)}
                    </span>
                  </div>
                  <div className="absolute inset-0 rounded-xl bg-black/20 flex items-center justify-center">
                    <Loader2 size={20} className="text-white animate-spin" />
                  </div>
                  <span className="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[9px] text-center">
                    {formatUploadBytes(att.loaded)}/{formatUploadBytes(att.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => cancelUpload(att.id)}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm"
                    title={`取消上传 ${att.name}`}
                  >
                    <X size={10} />
                  </button>
                </div>
              ),
            )}
            {failedUploads.map((failed) => (
              <button
                key={failed.id}
                type="button"
                onClick={() => void retryUpload(failed)}
                disabled={disabled}
                className="relative shrink-0 w-16 h-16 rounded-xl border border-red-300 bg-red-50 text-[10px] text-red-700 flex flex-col items-center justify-center gap-1"
                title={`重试 ${failed.file.name}`}
              >
                <RefreshCw size={16} />
                <span className="truncate w-full px-1">重试</span>
              </button>
            ))}
          </div>
        )}
        {belowAttachments}

        {/* Editor */}
        <div className="pt-1 pb-1">
          <MentionEditor
            ref={editorRef}
            content={text}
            onChange={onTextChange}
            onTriggerMention={onTriggerMention}
            placeholder={placeholder}
            disabled={disabled}
            allowedCategories={allowedCategories}
            onSubmitShortcut={onSubmitShortcut}
            {...(inlineAttachments ? { inlineAttachments: { actions: inlineActionsRef } } : {})}
          />
        </div>

        {/* Action bar */}
        <div className="flex items-center justify-between pt-1 pb-1">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handlePickImage}
              disabled={disabled}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="添加图片"
            >
              <ImagePlus size={20} />
            </button>
            <button
              type="button"
              onClick={handlePickFile}
              disabled={disabled}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="添加文件"
            >
              <Paperclip size={20} />
            </button>
            {(!allowedCategories || allowedCategories.includes('credential')) && (
              <button
                type="button"
                onClick={() => setCredentialPickerOpen(true)}
                disabled={disabled}
                className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
                title="引用凭证"
              >
                <KeyRound size={20} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setRepoPickerOpen(true)}
              disabled={disabled}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="引用代码库"
            >
              <Library size={20} />
            </button>
          </div>
          {children}
        </div>

        {/* Credential Picker: 分组凭证（当前团队 / 个人 / 其他团队）/ 临时（添加临时凭证表单） */}
        <PickerModal
          visible={credentialPickerOpen}
          title="引用凭证"
          primaryTabLabel="凭证"
          secondaryTab={
            taskId && allowTemporaryCredentials
              ? {
                  label: '临时',
                  content: (
                    <TemporaryCredentialForm
                      key={credentialPickerOpen ? 'picker-open' : 'picker-closed'}
                      onPickFile={() => {
                        setCredentialPickerOpen(false)
                        temporaryCredentialInputRef.current?.click()
                      }}
                      onPasteConfirm={(content) => {
                        handleTemporaryCredentialPaste(content)
                        setCredentialPickerOpen(false)
                      }}
                    />
                  ),
                }
              : undefined
          }
          groups={credentialCandidates.groups}
          loading={!credentialCandidates.loaded}
          onSelect={handleCredentialPick}
          searchable
          searchPlaceholder="搜索凭证"
          searchEmptyText="没有找到匹配的凭证"
          onClose={() => setCredentialPickerOpen(false)}
          emptyText="暂无可用凭证"
        />

        {/* Repo Picker */}
        <RepoPicker
          visible={repoPickerOpen}
          title="引用代码库"
          repos={repos}
          disabledId={repoId ?? null}
          teamId={teamId ?? null}
          groupByTeam
          currentLast
          currentLabel="当前任务"
          subtitle="description"
          onSelect={handleRepoPick}
          onClose={() => setRepoPickerOpen(false)}
        />
      </div>
    )
  },
)
TaskMessageEditor.displayName = 'TaskMessageEditor'
