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
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller.js'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { RepoPicker } from '@/components/repo-picker.js'
import { getFileIcon, truncateName } from '@/components/tasks/attachment-utils.js'
import {
  PASTE_CREDENTIAL_NAME,
  TemporaryCredentialForm,
} from '@/components/tasks/temporary-credential-form.js'
import type { RepoListResponse } from '@/lib/schemas/repos-api.js'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from '@/lib/sdk/modules/attachment.js'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files'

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
      children,
      onTriggerMention,
      onUploadingChange,
      blockOnFailedUpload = false,
      onSubmitShortcut,
      belowAttachments,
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

    const [uploading, setUploading] = useState(false)
    const [uploadingAttachments, setUploadingAttachments] = useState<UploadingAttachment[]>([])
    const [failedUploads, setFailedUploads] = useState<FailedUploadAttachment[]>([])

    const setUploadingState = useCallback((value: boolean) => setUploading(value), [])

    useEffect(() => {
      onUploadingChange?.(uploading || (blockOnFailedUpload && failedUploads.length > 0))
    }, [blockOnFailedUpload, failedUploads.length, onUploadingChange, uploading])
    const [credentialPickerOpen, setCredentialPickerOpen] = useState(false)
    const [credentials, setCredentials] = useState<CredentialSummary[]>([])

    // ── Drag state ──
    const [isDragging, setIsDragging] = useState(false)
    const dragCounterRef = useRef(0)

    const appRuntime = useOptionalAppRuntime()
    const currentUserId = appRuntime?.user?.id

    // 候选 = 代码库凭证（本库负责 + 其它库共享进来的，未冻结）+ 个人凭证（本人、未冻结）。
    // task 作用域临时凭证不进 picker，只从「临时」tab 添加。
    useEffect(() => {
      const client = getClient()
      if (!client) return
      // undefined = 全允许；显式不含 credential（创建/详情描述）时连候选都不拉。
      if (allowedCategories !== undefined && !allowedCategories.includes('credential')) return
      let cancelled = false
      const load = async () => {
        try {
          const [mine, repoCreds] = await Promise.all([
            client.credential.list(),
            repoId === undefined
              ? Promise.resolve([] as CredentialSummary[])
              : client.credential.list({ repoId }),
          ])
          const personal = mine.filter(
            (ds) =>
              ds.scope === 'personal' &&
              (currentUserId === undefined || ds.ownerUserId === currentUserId) &&
              !ds.frozen,
          )
          const repoUsable = repoCreds.filter((ds) => ds.scope === 'repo' && !ds.frozen)
          if (!cancelled) setCredentials([...repoUsable, ...personal])
        } catch {
          // Ignore errors
        }
      }
      void load()
      return () => {
        cancelled = true
      }
    }, [repoId, currentUserId, allowedCategories])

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

        setUploadingAttachments(pendingAttachments)
        setUploadingState(true)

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
              if (!controller.signal.aborted) {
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
        setUploadingState(false)
      },
      [onAttachmentsChange, setUploadingState, taskId],
    )

    const cancelUpload = useCallback((id: number) => {
      uploadControllersRef.current.get(id)?.abort()
      uploadControllersRef.current.delete(id)
      setUploadingAttachments((current) => current.filter((attachment) => attachment.id !== id))
    }, [])

    useEffect(
      () => () => {
        for (const controller of uploadControllersRef.current.values()) controller.abort()
        uploadControllersRef.current.clear()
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

    const handleImageChange = useCallback(
      async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files
        if (disabled || uploading || !files || files.length === 0) return

        try {
          await uploadFiles(Array.from(files))
        } finally {
          if (imageInputRef.current) {
            imageInputRef.current.value = ''
          }
        }
      },
      [disabled, uploading, uploadFiles],
    )

    const handleFileChange = useCallback(
      async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files
        if (disabled || uploading || !files || files.length === 0) return

        try {
          await uploadFiles(Array.from(files))
        } finally {
          if (fileInputRef.current) {
            fileInputRef.current.value = ''
          }
        }
      },
      [disabled, uploading, uploadFiles],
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
        if (disabled || uploading) return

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
        await uploadFiles(imageFiles)
      },
      [disabled, uploading, uploadFiles],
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

        if (disabled || uploading) return

        const files = e.dataTransfer?.files
        if (!files || files.length === 0) return

        await uploadFiles(Array.from(files))
      },
      [disabled, uploading, uploadFiles],
    )

    // ── Credential Picker ──

    // 代码库凭证在前（按归属库名、再按凭证名），个人凭证在后（按名称，再按 id）；
    // 每行固定带归属标签：库凭证 → 归属库名，个人凭证 →「个人」。
    const credentialPickerItems: PickerItem[] = useMemo(() => {
      const repoItems = credentials
        .filter((ds) => ds.scope === 'repo')
        .sort(
          (a, b) =>
            (a.ownerRepoName ?? '').localeCompare(b.ownerRepoName ?? '') ||
            a.name.localeCompare(b.name) ||
            a.id - b.id,
        )
        .map((ds) => ({ id: ds.id, label: ds.name, tag: ds.ownerRepoName ?? '库' }))
      const personalItems = credentials
        .filter((ds) => ds.scope === 'personal')
        .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
        .map((ds) => ({ id: ds.id, label: ds.name, tag: '个人' }))
      return [...repoItems, ...personalItems]
    }, [credentials])

    const handleCredentialPick = useCallback((item: PickerItem) => {
      if (typeof item.id === 'number')
        editorRef.current?.insertCredentialMention(item.id, item.label)
    }, [])

    // ── Repo Picker ──

    const handleRepoPick = useCallback(
      (id: number) => {
        const repo = repos.find((item) => item.id === id)
        editorRef.current?.insertRepoMention(id, repo?.name ?? '')
      },
      [repos],
    )

    // Expose insertMention for parent (task-input-bar Agent picker)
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
    const actionDisabled = disabled || uploading
    const attachmentUploadDisabled = actionDisabled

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
              att.type === 'image' ? (
                <div key={att.id} className="relative shrink-0 group">
                  <img
                    src={att.previewData}
                    alt={att.name}
                    className="w-16 h-16 object-cover rounded-xl border border-[#F0F0F0]"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveAttachment(att.id)}
                    disabled={actionDisabled}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm disabled:opacity-50"
                  >
                    <X size={10} />
                  </button>
                  {att.status === 'staged-temporary-credential' && (
                    <span className="absolute bottom-0 left-0 rounded-tr bg-white/90 px-1 text-xs">
                      🎫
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
                      {truncateName(att.name)}
                    </span>
                    {att.size !== undefined && (
                      <span className="text-[9px] text-[#888]">{formatUploadBytes(att.size)}</span>
                    )}
                    {att.status === 'staged-temporary-credential' && (
                      <span className="text-xs">🎫</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemoveAttachment(att.id)}
                    disabled={actionDisabled}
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
                disabled={actionDisabled}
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
            disabled={actionDisabled}
            allowedCategories={allowedCategories}
            onSubmitShortcut={onSubmitShortcut}
          />
        </div>

        {/* Action bar */}
        <div className="flex items-center justify-between pt-1 pb-1">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handlePickImage}
              disabled={attachmentUploadDisabled}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title={uploading ? '上传中...' : '添加图片'}
            >
              {uploading ? <Loader2 size={20} className="animate-spin" /> : <ImagePlus size={20} />}
            </button>
            <button
              type="button"
              onClick={handlePickFile}
              disabled={attachmentUploadDisabled}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title={uploading ? '上传中...' : '添加文件'}
            >
              {uploading ? <Loader2 size={20} className="animate-spin" /> : <Paperclip size={20} />}
            </button>
            {(!allowedCategories || allowedCategories.includes('credential')) && (
              <button
                type="button"
                onClick={() => setCredentialPickerOpen(true)}
                disabled={actionDisabled}
                className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
                title="引用凭证"
              >
                <KeyRound size={20} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setRepoPickerOpen(true)}
              disabled={actionDisabled}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="引用代码库"
            >
              <Library size={20} />
            </button>
          </div>
          {children}
        </div>

        {/* Credential Picker: 凭证（代码库在前、个人在后）/ 临时（添加临时凭证表单） */}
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
          items={credentialPickerItems}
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
          subtitle="description"
          onSelect={handleRepoPick}
          onClose={() => setRepoPickerOpen(false)}
        />
      </div>
    )
  },
)
TaskMessageEditor.displayName = 'TaskMessageEditor'
