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

import { ImagePlus, KeyRound, Library, Loader2, Paperclip, X } from 'lucide-react'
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
import { useStore } from 'zustand'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types.js'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { RepoPicker } from '@/components/repo-picker.js'
import { isAnnotatableImage, isImageFile } from '@/components/tasks/annotatable-image.js'
import { getFileIcon, truncateName } from '@/components/tasks/attachment-utils.js'
import {
  compressImageForUpload,
  IMAGE_COMPRESS_THRESHOLD_BYTES,
  isCompressibleImage,
  shouldCompressImage,
} from '@/components/tasks/image-compress.js'
import { ImageUploadSheet } from '@/components/tasks/image-upload-sheet.js'
import type {
  InlineAttachmentActions,
  InlineAttachmentPreviewItem,
} from '@/components/tasks/inline-attachment-extensions.js'
import { LargeFileUploadCard } from '@/components/tasks/large-file-upload-card.js'
import {
  LargeFileUploadConfirmSheet,
  LargeFileUploadSheet,
} from '@/components/tasks/large-file-upload-sheet.js'
import {
  PASTE_CREDENTIAL_NAME,
  TemporaryCredentialForm,
} from '@/components/tasks/temporary-credential-form.js'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import type { RepoListResponse } from '@/lib/schemas/repos-api.js'
import { errorText } from '@/lib/sdk'
import {
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentTooLargeMessage,
} from '@/lib/sdk/modules/attachment.js'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client.js'
import {
  registerLargeFileDraftInserter,
  useLargeFileUploadStore,
} from '@/services/large-file-upload-store.js'
import {
  type TaskDraftAttachment,
  type TaskDraftStore,
  useTaskDraftStore,
} from '@/services/task-draft-store.js'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files'
import { formatBytes } from '@/utils/format-bytes'
import { openFileRef } from '@/utils/open-file-ref'
import { isTouchPrimary } from '@/utils/platform'
import { ImageAnnotateIcon } from './image-annotate-icon'
import { useCredentialCandidates } from './use-credential-candidates.js'

const ATTACHMENT_LIMIT_MIB = ATTACHMENT_UPLOAD_MAX_BYTES / (1024 * 1024)

export interface TaskMessageEditorRef {
  /** 系统分享带来的文字：追加到正文末尾，不整段重设（保护在途附件占位） */
  appendText: (text: string) => void
  /**
   * 系统分享带来的文件：≤10 MiB 走现有附件上传，>10 MiB 直接进大文件队列。
   * 与手动选文件不同，不再弹「上传大文件?」确认——用户在分享时已经确认过。
   */
  attachSharedFiles: (files: File[]) => Promise<void>
  /** 插入一张图片并后台上传；返回节点 key（上传中占位已插入） */
  insertImageAndUpload: (file: File, preview?: string) => string | null
  /** 插入一张只显示本地预览的图片节点（暂不上传）；返回 key */
  insertPendingImage: (file: File, preview?: string) => string | null
  /** 按 canonical 引用插入一张已就绪的图片节点（预览入口，不上传）；返回 key */
  insertReadyImage: (ref: string, name: string, preview?: string) => string | null
  /** 预览入口：已有同一 canonical 引用的图就复用，否则插入；返回 key + 是否新建 */
  ensureReadyImage: (
    ref: string,
    name: string,
    preview?: string,
  ) => { key: string; created: boolean } | null
  /** 上传 pending 节点的原图（0 笔完成）；成功返回 true */
  uploadPendingImage: (key: string, signal?: AbortSignal) => Promise<boolean>
  /** 用新图替换指定节点的图片（标注完成）；成功返回 true */
  replaceInlineImage: (key: string, file: File, signal?: AbortSignal) => Promise<boolean>
  /** 按 key 删除节点（取消本次新建的图） */
  removeAttachment: (key: string) => void
  /** 主动收起输入焦点（截图后进标注页时用，避免键盘把内容区压小） */
  blur: () => void
  /** Insert an agent mention chip at the current cursor position */
  insertMention: (agentId: number, label?: string) => void
  /** Insert a human member mention chip at the current cursor position */
  insertUserMention: (userId: number, label?: string) => void
  consumeMentionTrigger: () => void
  /** 正文里出现的智能体 mention，按出现顺序、去重（提交时译成 assign_agent）。 */
  getMentionedAgentIds: () => number[]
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
  error?: string
  /** 图片的本地预览；失败卡上直接显示缩略图，点开再给详情 */
  preview?: string
}

const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024

/**
 * 后台上传缓存：离开页面后请求继续，状态（含失败原因与 File）留在这里。
 * key 由调用方给（创建层用账号级草稿 key）；只在内存里，刷新即失效。
 */
const uploadStateCache = new Map<
  string,
  { uploading: UploadingAttachment[]; failed: FailedUploadAttachment[] }
>()

/** 后台请求的控制器：按缓存键登记，取消草稿时能一起中止。 */
const backgroundControllers = new Map<string, Set<AbortController>>()

/** 创建成功 / 不保留草稿时清掉后台缓存，并中止还在传的请求；不传 key 时清空全部。 */
export function clearUploadCache(key?: string): void {
  const keys =
    key === undefined ? [...backgroundControllers.keys(), ...uploadStateCache.keys()] : [key]
  for (const item of keys) {
    for (const controller of backgroundControllers.get(item) ?? []) controller.abort()
    backgroundControllers.delete(item)
    uploadStateCache.delete(item)
  }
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
  /** 点截图按钮（工具行取景框）；不传则不渲染这个按钮 */
  onScreenshot?: () => void
  /** 标注中：截图按钮置灰 */
  annotating?: boolean
  /** 点草稿里的内联图：交给标注页（不传则走普通预览） */
  onInlineImageAnnotate?: (item: { key: string; src: string; name: string }) => void
  /** 输入框里正在标注的图被删除（退格 / ✕）：通知上层关闭标注 */
  onInlineImageRemoved?: (key: string) => void
  /** 图片 / 文件上传后直接插进正文（任务评论输入区用）。默认 false = 现有附件条 */
  inlineAttachments?: boolean
  /** 点内联项时打开预览（任务详情页传入现有 handlePreviewRequest） */
  onAttachmentPreview?: AttachmentPreviewRequestHandler
  /** 大文件上传完成后没有挂载编辑器时，把引用写进这个任务的持久化草稿 */
  draftStore?: TaskDraftStore
  /** 工具栏最左侧的自定义动作（创建层的 @ 成员） */
  leadingActions?: React.ReactNode
  /** 编辑器与工具栏之间的自定义行（创建层的成员摘要 / 状态提示） */
  aboveToolbar?: React.ReactNode
  /** 撑满父容器高度（桌面右栏整页的创建层用）；默认随内容高度 */
  fillHeight?: boolean
  /** 卸载时不让上传中止：创建层 / 任务评论离开页面后仍在后台传 */
  persistUploads?: boolean
  /** 后台上传状态的缓存键（创建层传草稿 key）：回来时恢复上传中 / 失败卡 */
  uploadCacheKey?: string
  /** 后台上传完成时回调（用于写进持久化草稿，回来时恢复成已完成附件） */
  onUploaded?: (attachment: TaskDraftAttachment) => void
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
      onScreenshot,
      annotating = false,
      onInlineImageAnnotate,
      onInlineImageRemoved,
      inlineAttachments = false,
      onAttachmentPreview,
      draftStore,
      leadingActions,
      aboveToolbar,
      fillHeight = false,
      persistUploads = false,
      uploadCacheKey,
      onUploaded,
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
    const uploadingRef = useRef(uploadingAttachments)
    const failedRef = useRef(failedUploads)
    const mountedRef = useRef(true)
    const cacheUploading = useCallback(
      (update: (current: UploadingAttachment[]) => UploadingAttachment[]) => {
        const next = update(uploadingRef.current)
        uploadingRef.current = next
        setUploadingAttachments(next)
        if (uploadCacheKey)
          uploadStateCache.set(uploadCacheKey, { uploading: next, failed: failedRef.current })
      },
      [uploadCacheKey],
    )
    const cacheFailed = useCallback(
      (update: (current: FailedUploadAttachment[]) => FailedUploadAttachment[]) => {
        const next = update(failedRef.current)
        failedRef.current = next
        setFailedUploads(next)
        if (uploadCacheKey)
          uploadStateCache.set(uploadCacheKey, { uploading: uploadingRef.current, failed: next })
      },
      [uploadCacheKey],
    )
    useEffect(() => {
      if (!uploadCacheKey) return
      // 重新挂载后，仍在后台传的进度由缓存继续刷新。
      const timer = window.setInterval(() => {
        const saved = uploadStateCache.get(uploadCacheKey)
        if (!saved) return
        if (JSON.stringify(saved.uploading) !== JSON.stringify(uploadingRef.current)) {
          uploadingRef.current = saved.uploading
          setUploadingAttachments(saved.uploading)
        }
        if (JSON.stringify(saved.failed) !== JSON.stringify(failedRef.current)) {
          failedRef.current = saved.failed
          setFailedUploads(saved.failed)
        }
      }, 500)
      return () => window.clearInterval(timer)
    }, [uploadCacheKey])
    useEffect(() => {
      mountedRef.current = true
      if (!uploadCacheKey) return
      const saved = uploadStateCache.get(uploadCacheKey)
      if (!saved) return
      uploadingRef.current = saved.uploading
      failedRef.current = saved.failed
      setUploadingAttachments(saved.uploading)
      setFailedUploads(saved.failed)
      return () => {
        mountedRef.current = false
      }
    }, [uploadCacheKey])
    // 选中的图片里有 >1MiB 的 JPEG/PNG 时，先弹 sheet；确认前不插入、不上传
    const [pendingUpload, setPendingUpload] = useState<File[] | null>(null)
    const sheetSubmittingRef = useRef(false)
    // >10 MiB 的文件先确认存到执行者电脑；确认后才进上传队列
    const [pendingLargeFiles, setPendingLargeFiles] = useState<File[] | null>(null)
    /** 同一次选择里小图先弹压缩确认时，大文件等这个抽屉关掉再确认，避免两层抽屉叠着 */
    const deferredLargeFilesRef = useRef<File[]>([])
    const [largeSheetJobId, setLargeSheetJobId] = useState<string | null>(null)
    // 失败附件点开后的详情层：重试 / 移除都在层里，卡片上不放操作
    const [failedSheetId, setFailedSheetId] = useState<number | null>(null)
    // 分类 / 解码探测是 async 的：占位还没插进去前也要算「上传中」，否则发送快捷键会抢跑。
    const [inlinePreparing, setInlinePreparing] = useState(0)

    // ── 内联附件：上传状态机（inlineAttachments 时走这条，附件条那条不动）──
    const inlineActionsRef = useRef<InlineAttachmentActions | null>(null)
    const inlineFilesRef = useRef(new Map<string, File>())
    const inlineControllersRef = useRef(new Map<string, AbortController>())
    // 已被标注图替换的节点：原图上传晚到也不能再回写
    const replacedKeysRef = useRef(new Set<string>())
    // 仅本地预览、还没上传的节点；完成标注时才上传
    const pendingKeysRef = useRef(new Set<string>())
    // 替换期间单独登记：对账插件只看 inlineActive，而原图上传早就结束了，
    // 不登记就会被自己的对账规则当场判成「上传失败」（缩略图闪一下红字）
    const replacingKeysRef = useRef(new Set<string>())
    const inlineActiveRef = useRef(new Set<string>())
    const inlineFailedRef = useRef(new Set<string>())
    const inlineKeyRef = useRef(0)
    const [inlineCounts, setInlineCounts] = useState({ uploading: 0, failed: 0 })

    // ── 大文件上传（模块级 store；切任务/切页面不中断）──
    const largeFileJobs = useStore(useLargeFileUploadStore, (state) => state.jobs)
    const enqueueLargeFiles = useLargeFileUploadStore((state) => state.enqueue)
    const cancelLargeFile = useLargeFileUploadStore((state) => state.cancel)
    const resumeLargeFile = useLargeFileUploadStore((state) => state.resume)
    const retryLargeFile = useLargeFileUploadStore((state) => state.retry)
    const setVisibleTask = useLargeFileUploadStore((state) => state.setVisibleTask)

    const taskLargeFiles = useMemo(
      () =>
        inlineAttachments && taskId
          ? Object.values(largeFileJobs).filter(
              (job) => job.taskId === taskId && job.status !== 'ready',
            )
          : [],
      [inlineAttachments, largeFileJobs, taskId],
    )
    const largeSheetJob = largeSheetJobId ? largeFileJobs[largeSheetJobId] : undefined
    const failedSheetJob = failedUploads.find((item) => item.id === failedSheetId) ?? null

    // 挂载期间登记「完成后追加到编辑器末尾」；卸载后回落到持久化草稿。
    useEffect(() => {
      if (!inlineAttachments || !taskId) return
      return registerLargeFileDraftInserter(taskId, ({ ref, name }) => {
        const editor = editorRef.current
        if (!editor) return false
        editor.appendWorkfileRef(ref, name)
        return true
      })
    }, [inlineAttachments, taskId])

    // 这个任务的卡片可见时失败不再弹 toast；离开任务页才提示一次。
    useEffect(() => {
      if (!inlineAttachments || !taskId) return
      setVisibleTask(taskId)
      return () => setVisibleTask(null)
    }, [inlineAttachments, taskId, setVisibleTask])

    // 任务完成（ready 后等插入草稿）或 job 被移除时，抽屉跟着关掉。
    useEffect(() => {
      const job = largeSheetJobId ? largeFileJobs[largeSheetJobId] : undefined
      if (largeSheetJobId && (!job || job.status === 'ready')) setLargeSheetJobId(null)
    }, [largeFileJobs, largeSheetJobId])

    const syncInlineCounts = useCallback(() => {
      setInlineCounts({
        uploading: inlineActiveRef.current.size,
        failed: inlineFailedRef.current.size,
      })
    }, [])

    // 在途上传 = 仍有占位附件；支持多个上传批次并行（随时追加）
    const uploading = uploadingAttachments.length > 0

    useEffect(() => {
      // failedUploads 里既有附件条的失败，也有「离开页面后回来」恢复的失败卡：
      // 两种都要挡住发送，否则一发送就把失败的文件连同草稿一起清掉。
      const hasFailed = inlineCounts.failed > 0 || failedUploads.length > 0
      const blocked = inlineAttachments
        ? inlineCounts.uploading > 0 || hasFailed || inlinePreparing > 0 || pendingUpload !== null
        : uploading || (blockOnFailedUpload && hasFailed)
      onUploadingChange?.(blocked)
    }, [
      blockOnFailedUpload,
      failedUploads.length,
      inlineAttachments,
      inlineCounts.failed,
      inlineCounts.uploading,
      inlinePreparing,
      onUploadingChange,
      pendingUpload,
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

        const oversized = files.filter((file) => file.size > ATTACHMENT_UPLOAD_MAX_BYTES)
        if (oversized.length > 0) {
          const hint = '更大的文件请在任务对话中上传'
          toast.error(
            oversized.length === 1
              ? `${oversized[0].name}: 长期附件最大 ${ATTACHMENT_LIMIT_MIB} MiB，${hint}`
              : `${oversized.length} 个文件超过 ${ATTACHMENT_LIMIT_MIB} MiB 上限，${hint}`,
          )
          files = files.filter((file) => file.size <= ATTACHMENT_UPLOAD_MAX_BYTES)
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

        cacheUploading((current) => [...current, ...pendingAttachments])

        await Promise.all(
          files.map(async (file, index) => {
            const pendingAttachment = pendingAttachments[index]
            const previewData =
              pendingAttachment.type === 'image'
                ? readImagePreview(file).then((preview) => {
                    cacheUploading((current) =>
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
            if (persistUploads && uploadCacheKey) {
              const active = backgroundControllers.get(uploadCacheKey) ?? new Set()
              active.add(controller)
              backgroundControllers.set(uploadCacheKey, active)
            }
            try {
              const [result, resolvedPreviewData] = await Promise.all([
                client.attachment.upload({
                  ...(taskId ? { taskId } : {}),
                  file,
                  signal: controller.signal,
                  onProgress: (loaded) => {
                    cacheUploading((current) =>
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
              onUploaded?.(completedAttachment)
              cacheUploading((current) =>
                current.filter((attachment) => attachment.id !== pendingAttachment.id),
              )
            } catch (err) {
              // 只读账号的上传由全局弹窗提示：不留失败占位、不再叠「上传失败」toast。
              // 失败要留在缓存里：离开页面后失败不会弹 toast，回来仍要看到失败卡。
              if (
                (err as { code?: string }).code !== 'ReadOnlyAccount' &&
                !controller.signal.aborted
              ) {
                if (mountedRef.current) console.error('[TaskMessageEditor] Upload failed:', err)
                const preview = isImageFile(file) ? await readImagePreview(file) : undefined
                cacheFailed((current) => [
                  ...current,
                  {
                    id: pendingAttachment.id,
                    file,
                    error: errorText(err),
                    ...(preview ? { preview } : {}),
                  },
                ])
              }
              cacheUploading((current) =>
                current.filter((attachment) => attachment.id !== pendingAttachment.id),
              )
            } finally {
              uploadControllersRef.current.delete(pendingAttachment.id)
              if (uploadCacheKey) backgroundControllers.get(uploadCacheKey)?.delete(controller)
            }
          }),
        )
      },
      [
        onAttachmentsChange,
        taskId,
        cacheUploading,
        cacheFailed,
        onUploaded,
        persistUploads,
        uploadCacheKey,
      ],
    )

    const cancelUpload = useCallback(
      (id: number) => {
        uploadControllersRef.current.get(id)?.abort()
        uploadControllersRef.current.delete(id)
        cacheUploading((current) => current.filter((attachment) => attachment.id !== id))
      },
      [cacheUploading],
    )

    const uploadInlineOne = useCallback(
      async (key: string) => {
        const file = inlineFilesRef.current.get(key)
        const client = getClient()
        if (!file || !client) {
          // 两个原因分开记：只写一句「跳过」等于没记，下次还得再猜一次
          console.error('[图片标注] 上传未开始', {
            key,
            reason: !file ? 'file-missing' : 'client-missing',
          })
          // 调用方在这之前已经把它记成在途；不清就会永远 ≥1，发送被永久挡住
          inlineActiveRef.current.delete(key)
          inlineFilesRef.current.delete(key)
          syncInlineCounts()
          return
        }
        // 重入保护：同一 key 只允许一个在途请求
        if (inlineControllersRef.current.has(key)) return
        const controller = new AbortController()
        inlineControllersRef.current.set(key, controller)
        inlineActiveRef.current.add(key)
        syncInlineCounts()
        try {
          const result = await client.attachment.upload({
            ...(taskId ? { taskId } : {}),
            file,
            signal: controller.signal,
          })
          // 已被标注图替换：原图结果作废，晚到的 src 不能盖掉标注图
          if (replacedKeysRef.current.has(key)) return
          inlineFailedRef.current.delete(key)
          // 压缩后扩展名可能从 .png 变 .jpg：名字跟 Server 返回的文件走，别让节点名和实际文件对不上。
          editorRef.current?.updateAttachment(key, {
            status: 'ready',
            src: result.attachmentRef,
            name: result.filename,
          })
          onUploaded?.({
            id: result.id,
            contentRef: result.attachmentRef,
            name: result.filename,
            size: result.sizeBytes,
            type: file.type.startsWith('image/') ? 'image' : 'file',
            previewData: '',
            status: 'ready',
          })
        } catch (err) {
          // 已被标注图替换：原图晚到的失败不能把标注图的 ready 覆盖成 failed
          if (replacedKeysRef.current.has(key)) return
          // 只读账号的上传由全局弹窗提示，这边不留失败节点；
          // 但错误必须留痕：这一条以前静默返回，事后查不到（负责人要求「有错就有记录」）
          if ((err as { code?: string }).code === 'ReadOnlyAccount') {
            console.error('[TaskMessageEditor] Inline upload rejected (read-only):', err)
            return
          }
          // 用户主动取消（如关闭页面）不提示
          if (controller.signal.aborted) return
          console.error('[TaskMessageEditor] Inline upload failed:', err)
          editorRef.current?.updateAttachment(key, { status: 'failed' })
          inlineFailedRef.current.add(key)
          if (mountedRef.current) toast.error(`${file.name} 上传失败`)
          // 离开页面后内联节点会随正文一起丢：把文件留在缓存里，回来是失败卡，可以重传。
          if (persistUploads && uploadCacheKey) {
            const preview = isImageFile(file) ? await readImagePreview(file) : undefined
            cacheFailed((current) =>
              current.some((item) => item.file === file)
                ? current
                : [
                    ...current,
                    {
                      id: -Date.now() - Math.floor(Math.random() * 1000),
                      file,
                      error: errorText(err),
                      ...(preview ? { preview } : {}),
                    },
                  ],
            )
          }
        } finally {
          inlineControllersRef.current.delete(key)
          inlineActiveRef.current.delete(key)
          syncInlineCounts()
        }
      },
      [syncInlineCounts, taskId, onUploaded, persistUploads, uploadCacheKey, cacheFailed],
    )

    const uploadInline = useCallback(
      async (files: File[], options?: { original?: boolean }) => {
        if (files.length === 0) return
        if (!getClient()) {
          toast.error('上传服务未就绪，请稍后重试')
          return
        }
        const editor = editorRef.current
        if (!editor) {
          toast.error('输入区未就绪，请稍后重试')
          return
        }
        const original = options?.original === true
        const accepted: File[] = []
        const oversized: File[] = []
        for (const file of files) {
          if (file.size <= ATTACHMENT_UPLOAD_MAX_BYTES) {
            accepted.push(file)
            continue
          }
          // 超限的图如果会压缩，先放行；压完仍超限时由上传错误兜底。
          if (!original && isCompressibleImage(file)) {
            accepted.push(file)
            continue
          }
          oversized.push(file)
        }
        if (oversized.length > 0) {
          toast.error(
            oversized.length === 1
              ? `${oversized[0].name}: ${attachmentTooLargeMessage()}`
              : `${oversized.length} 个文件超过 ${ATTACHMENT_LIMIT_MIB} MiB 上限`,
          )
        }
        if (accepted.length === 0) return

        setInlinePreparing((count) => count + 1)
        try {
          // 只有能解码的图片才进图片节点；HEIC/TIFF/PSD 等走文件节点，避免点进白屏标注。
          const classified = await Promise.all(
            accepted.map(async (file) => ({
              file,
              type: (await isAnnotatableImage(file)) ? ('image' as const) : ('file' as const),
            })),
          )
          const items = classified.map(({ file, type }) => {
            const key = `inline-${Date.now()}-${inlineKeyRef.current++}`
            inlineFilesRef.current.set(key, file)
            return { key, name: file.name, type }
          })

          // 先登记成「在上传中」，再插占位：
          // 对账插件在插入那次事务里就会检查「uploading 但上传表没有 → 标失败」，
          // 顺序反了会把刚开始传的项立刻标成失败。
          for (const item of items) inlineActiveRef.current.add(item.key)
          syncInlineCounts()

          // 不抢焦点：从工具栏选文件时键盘本来是收着的，插入不该把键盘弹出来
          editor.insertAttachmentPlaceholders(items, { focus: false })
          // 小图先挂本地缩略图，不等上传完成
          for (const item of items) {
            if (item.type !== 'image') continue
            const file = inlineFilesRef.current.get(item.key)
            if (!file || file.size > MAX_IMAGE_PREVIEW_BYTES) continue
            void readImagePreview(file).then((preview) => {
              if (preview) editorRef.current?.updateAttachment(item.key, { preview })
            })
          }

          // 压缩和上传流水线：每张压完就传，不等整批；并发上限 2，避免多张 4K 同时解码。
          let compressionFailed = false
          const queue = [...items]
          const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
            for (;;) {
              const item = queue.shift()
              if (!item) break
              const file = inlineFilesRef.current.get(item.key)
              if (item.type === 'image' && file && !original && shouldCompressImage(file)) {
                const result = await compressImageForUpload(file)
                if (result.failed) compressionFailed = true
                if (result.file !== file) {
                  inlineFilesRef.current.set(item.key, result.file)
                  // 压缩可能把 PNG 改成 JPG，节点名先跟着换，上传完成再用 Server 文件名校准。
                  editorRef.current?.updateAttachment(item.key, { name: result.file.name })
                }
              }
              await uploadInlineOne(item.key)
            }
          })
          await Promise.all(workers)
          if (compressionFailed) toast.error('部分图片压缩失败，已上传原图')
        } finally {
          setInlinePreparing((count) => count - 1)
        }
      },
      [syncInlineCounts, uploadInlineOne],
    )

    useEffect(
      () => () => {
        if (!persistUploads) {
          for (const controller of uploadControllersRef.current.values()) controller.abort()
          uploadControllersRef.current.clear()
          // 内联上传同理：离开页面就中止，别让请求挂着、File 一直留在内存里
          for (const controller of inlineControllersRef.current.values()) controller.abort()
          inlineControllersRef.current.clear()
          inlineActiveRef.current.clear()
        }
      },
      [persistUploads],
    )

    /** 插入一张图片占位并后台上传；返回 key，失败返回 null */
    const insertImageAndUpload = useCallback(
      (file: File, preview?: string): string | null => {
        const editor = editorRef.current
        const client = getClient()
        if (!editor || !client) {
          toast.error('输入区未就绪，请稍后重试')
          return null
        }
        if (file.size > ATTACHMENT_UPLOAD_MAX_BYTES) {
          toast.error(attachmentTooLargeMessage())
          return null
        }
        const key = `inline-${Date.now()}-${inlineKeyRef.current++}`
        inlineFilesRef.current.set(key, file)
        inlineActiveRef.current.add(key)
        syncInlineCounts()
        // 截图后马上进标注页：不抢焦点，否则键盘会把内容区压小
        editor.insertAttachmentPlaceholders([{ key, name: file.name, type: 'image' }], {
          focus: false,
        })
        if (preview) {
          // 调用方（截图入口）已经为同一张图读过 dataURL，直接复用，不再读第二遍
          editorRef.current?.updateAttachment(key, { preview })
        } else {
          void readImagePreview(file).then((next) => {
            if (next) editorRef.current?.updateAttachment(key, { preview: next })
          })
        }
        void uploadInlineOne(key)
        return key
      },
      [syncInlineCounts, uploadInlineOne],
    )

    /** 插入一张只显示本地预览的图片（暂不上传）；返回 key，失败返回 null */
    const insertPendingImage = useCallback(
      (file: File, preview?: string): string | null => {
        const editor = editorRef.current
        if (!editor) {
          toast.error('输入区未就绪，请稍后重试')
          return null
        }
        if (file.size > ATTACHMENT_UPLOAD_MAX_BYTES) {
          toast.error(attachmentTooLargeMessage())
          return null
        }
        const key = `inline-${Date.now()}-${inlineKeyRef.current++}`
        pendingKeysRef.current.add(key)
        // pending 在标注打开期间算「在途」；关闭 / 删除后不再在途，撤销恢复会被对账清掉
        inlineActiveRef.current.add(key)
        syncInlineCounts()
        inlineFilesRef.current.set(key, file)
        editor.insertAttachmentPlaceholders(
          [{ key, name: file.name, type: 'image', preview: preview ?? null, status: 'pending' }],
          { focus: false, atEnd: true },
        )
        if (!preview) {
          void readImagePreview(file).then((next) => {
            if (next) editorRef.current?.updateAttachment(key, { preview: next })
          })
        }
        return key
      },
      [syncInlineCounts],
    )

    /** 插入一张已就绪的图片节点（引用原附件 / 工作区文件），不上传；返回 key */
    const insertReadyImage = useCallback(
      (ref: string, name: string, preview?: string): string | null => {
        const editor = editorRef.current
        if (!editor) {
          toast.error('输入区未就绪，请稍后重试')
          return null
        }
        const key = `inline-${Date.now()}-${inlineKeyRef.current++}`
        editor.insertAttachmentPlaceholders(
          [
            {
              key,
              name,
              type: 'image',
              preview: preview ?? null,
              status: 'ready',
              src: ref,
              sourceRef: ref,
            },
          ],
          { focus: false, atEnd: true },
        )
        return key
      },
      [],
    )

    /** 预览入口：已有同一 canonical 引用的图就复用，否则插入；返回 key + 是否新建 */
    const ensureReadyImage = useCallback(
      (ref: string, name: string, preview?: string): { key: string; created: boolean } | null => {
        const editor = editorRef.current
        if (!editor) {
          toast.error('输入区未就绪，请稍后重试')
          return null
        }
        const existing = editor.findAttachmentKeyBySrc(ref)
        if (existing) {
          // 复用已有节点时不要改 name / preview：它可能已经是上一次的标注图，
          // 改回原图会让缩略图和评论里的实际附件不一致。
          return { key: existing, created: false }
        }
        const key = insertReadyImage(ref, name, preview)
        return key ? { key, created: true } : null
      },
      [insertReadyImage],
    )

    /** 上传 pending 节点的原图（0 笔完成）；成功返回 true */
    const uploadPendingImage = useCallback(
      async (key: string, signal?: AbortSignal): Promise<boolean> => {
        const file = inlineFilesRef.current.get(key)
        const client = getClient()
        if (!file || !client) {
          console.error('[图片标注] 上传 pending 图失败：文件或客户端缺失', { key })
          if (!signal?.aborted) toast.error('图片还在准备，请稍后重试')
          return false
        }
        // 标注打开期间节点保持干净缩略图：上传状态由标注页页脚承担，不切 uploading
        try {
          const result = await client.attachment.upload({
            ...(taskId ? { taskId } : {}),
            file,
            signal,
          })
          if (signal?.aborted) return false
          pendingKeysRef.current.delete(key)
          inlineActiveRef.current.delete(key)
          inlineFilesRef.current.delete(key)
          syncInlineCounts()
          editorRef.current?.updateAttachment(key, {
            status: 'ready',
            src: result.attachmentRef,
            name: result.filename,
            preview: null,
          })
          return true
        } catch (err) {
          if (signal?.aborted) return false
          if ((err as { code?: string }).code === 'ReadOnlyAccount') {
            console.error('[图片标注] 只读账号拒绝上传原图:', err)
            return false
          }
          console.error('[TaskMessageEditor] 上传 pending 图失败:', err)
          // 失败留在 pending：节点只显示本地图，不写状态文字；具体原因由这里 toast 一次。
          editorRef.current?.updateAttachment(key, { status: 'pending' })
          toast.error(errorText(err))
          return false
        }
      },
      [taskId],
    )

    /** 标注完成：上传新图并替换该节点的图片 */
    const replaceInlineImage = useCallback(
      async (key: string, file: File, signal?: AbortSignal): Promise<boolean> => {
        const client = getClient()
        if (!client) {
          console.error('[图片标注] 替换标注图失败：client-missing', { key })
          if (!signal?.aborted) toast.error('输入区未就绪，请稍后重试')
          return false
        }
        replacingKeysRef.current.add(key)
        // 标注打开期间节点保持干净缩略图：保存状态由标注页页脚承担
        try {
          // 不设应用层超时：慢上传交给传输层，自己再加一层只会把正常慢传误杀成失败
          const result = await client.attachment.upload({
            ...(taskId ? { taskId } : {}),
            file,
            signal,
          })
          if (signal?.aborted) return false
          // 成功：这张节点从此显示标注图，原图晚到的结果作废。
          // 只有在成功时才标记——失败时还要靠原图把 src 补上，否则取消标注后
          // 节点没有 src，发送时会被序列化逻辑静默丢掉。
          replacedKeysRef.current.add(key)
          pendingKeysRef.current.delete(key)
          inlineActiveRef.current.delete(key)
          inlineFilesRef.current.delete(key)
          editorRef.current?.updateAttachment(key, {
            status: 'ready',
            src: result.attachmentRef,
            // 名字跟着文件走：调用方传的是「沿用原图名」的文件，这里不再写死
            name: file.name,
            // preview 是插入时生成的原始截图 data URL；不清掉，缩略图和再次标注都会用回原图
            preview: null,
          })
          // 替换成功：这张图已经转正，原图那次失败不再成立。
          // 不清掉会让发送门禁一直看到 failed > 0——图是对的、缩略图也正常，发送却永远灰着。
          inlineFailedRef.current.delete(key)
          syncInlineCounts()
          return true
        } catch (err) {
          if (signal?.aborted) return false
          if ((err as { code?: string }).code === 'ReadOnlyAccount') {
            console.error('[图片标注] 只读账号拒绝上传标注图:', err)
            return false
          }
          console.error('[TaskMessageEditor] Replace inline image failed:', err)
          // 失败保留标注页，用户可再点一次完成；具体原因由这里 toast 一次。
          // 不 abort 原图上传：它是这张图此刻唯一的 src 来源。
          // 三态回落：还在传 → uploading；已成功（有 src）→ ready；原图也失败 → failed（否则会
          // 出现「ready 但没有 src」，发送时被序列化静默丢掉）。
          if (pendingKeysRef.current.has(key)) {
            // 截图 pending：原图本就没上传，失败必须留在 pending，不能变成无 src 的 ready
            editorRef.current?.updateAttachment(key, { status: 'pending' })
          } else {
            const originalStillUploading = inlineControllersRef.current.has(key)
            const originalFailed = inlineFailedRef.current.has(key)
            editorRef.current?.updateAttachment(key, {
              status: originalStillUploading ? 'uploading' : originalFailed ? 'failed' : 'ready',
            })
          }
          toast.error(errorText(err))
          return false
        } finally {
          replacingKeysRef.current.delete(key)
        }
      },
      [taskId, syncInlineCounts],
    )

    /** 按 key 删除节点（取消本次新建的图） */
    const removeAttachment = useCallback(
      (key: string) => {
        inlineControllersRef.current.get(key)?.abort()
        inlineControllersRef.current.delete(key)
        inlineFilesRef.current.delete(key)
        inlineActiveRef.current.delete(key)
        inlineFailedRef.current.delete(key)
        pendingKeysRef.current.delete(key)
        editorRef.current?.removeAttachment(key)
        syncInlineCounts()
      },
      [syncInlineCounts],
    )

    const retryUpload = useCallback(
      async (failed: FailedUploadAttachment) => {
        if (retryingRef.current) return
        retryingRef.current = true
        cacheFailed((current) => current.filter((item) => item.id !== failed.id))
        try {
          // 评论的内联附件回到正文里；创建层 / 附件条走普通上传。
          if (inlineAttachments) await uploadInline([failed.file], { original: true })
          else await uploadFiles([failed.file])
        } finally {
          retryingRef.current = false
        }
      },
      [uploadFiles, uploadInline, inlineAttachments, cacheFailed],
    )

    const handlePickImage = useCallback(() => {
      imageInputRef.current?.click()
    }, [])

    const handlePickFile = useCallback(() => {
      fileInputRef.current?.click()
    }, [])

    /** 小图压缩确认关掉后，再把同一批里的大文件交给「上传大文件」确认抽屉。 */
    const openDeferredLargeFiles = useCallback(() => {
      const deferred = deferredLargeFilesRef.current
      deferredLargeFilesRef.current = []
      if (deferred.length > 0) setPendingLargeFiles(deferred)
    }, [])

    const addFiles = useCallback(
      async (files: File[]) => {
        if (!inlineAttachments) {
          await uploadFiles(files)
          return
        }
        // 没有 taskId 时无法 start（Server 需要任务才能确定执行者电脑），保持原有上限拒绝。
        if (!taskId) {
          await uploadInline(files, { original: false })
          return
        }
        // >10 MiB 一律走大文件，不压缩；小文件仍走原来的内联上传 / 压缩确认。
        const smallFiles = files.filter((file) => file.size <= ATTACHMENT_UPLOAD_MAX_BYTES)
        const largeFiles = files.filter((file) => file.size > ATTACHMENT_UPLOAD_MAX_BYTES)

        if (smallFiles.length > 0) {
          // 格式本身压不了（GIF/WebP/SVG/HEIC/TIFF/PSD 等）且 >1MiB：只提示一次，仍传原图。
          if (
            smallFiles.some(
              (file) =>
                file.size > IMAGE_COMPRESS_THRESHOLD_BYTES &&
                isImageFile(file) &&
                !isCompressibleImage(file),
            )
          ) {
            toast.info('此格式暂不支持压缩，已上传原图')
          }
          // 选中的图里有 >1MiB 的 JPEG/PNG：先让用户确认压缩 / 原图，确认前不插节点。
          if (smallFiles.some(shouldCompressImage)) {
            sheetSubmittingRef.current = false
            setPendingUpload(smallFiles)
            deferredLargeFilesRef.current = largeFiles
            return
          }
          await uploadInline(smallFiles, { original: false })
        }

        if (largeFiles.length > 0) setPendingLargeFiles(largeFiles)
      },
      [inlineAttachments, taskId, uploadFiles, uploadInline],
    )

    const cancelPendingUpload = useCallback(() => {
      sheetSubmittingRef.current = false
      setPendingUpload(null)
      openDeferredLargeFiles()
    }, [openDeferredLargeFiles])
    const confirmPendingUpload = useCallback(
      (original: boolean) => {
        if (sheetSubmittingRef.current) return
        sheetSubmittingRef.current = true
        const files = pendingUpload
        setPendingUpload(null)
        openDeferredLargeFiles()
        if (files) void uploadInline(files, { original })
      },
      [openDeferredLargeFiles, pendingUpload, uploadInline],
    )

    const confirmLargeUpload = useCallback(() => {
      const files = pendingLargeFiles
      setPendingLargeFiles(null)
      if (!files || !taskId) return
      // 没有挂载编辑器时（发送中 / 页面已离开）写进这个任务的持久化草稿。
      enqueueLargeFiles(taskId, files, draftStore ?? useTaskDraftStore)
    }, [draftStore, enqueueLargeFiles, pendingLargeFiles, taskId])

    const cancelLargeUpload = useCallback(() => {
      setPendingLargeFiles(null)
    }, [])

    const handleCancelLargeJob = useCallback(
      (jobId: string) => {
        cancelLargeFile(jobId)
        setLargeSheetJobId(null)
      },
      [cancelLargeFile],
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

    // 插入引用后把焦点交还输入框（仅桌面端）：否则 Ctrl/⌘+Enter 收不到，用户得再点一下。
    // 手机端保持现状，不主动回焦，避免选完引用又多弹一次软键盘。
    const focusEditorAfterPicker = useCallback(() => {
      if (isTouchPrimary()) return
      editorRef.current?.focus()
    }, [])

    const handleCredentialPick = useCallback(
      (item: PickerItem) => {
        if (typeof item.id !== 'number') return
        editorRef.current?.insertCredentialMention(item.id, item.label)
        focusEditorAfterPicker()
      },
      [focusEditorAfterPicker],
    )

    // ── Repo Picker ──

    const handleRepoPick = useCallback(
      (id: number | null) => {
        if (id === null) return
        const repo = repos.find((item) => item.id === id)
        editorRef.current?.insertRepoMention(id, repo?.name ?? '')
        focusEditorAfterPicker()
      },
      [repos, focusEditorAfterPicker],
    )

    // Expose insertMention for parent (task-input-bar Agent picker)
    // 内联状态下，节点视图通过这个稳定 ref 回调到上传状态机
    inlineActionsRef.current = {
      onPreview: (item: InlineAttachmentPreviewItem, anchor) => {
        // 标注页开着的时候不接图片点击：已经有未保存的笔画，绝不能一键切到另一张图把它换掉
        if (annotating) {
          // 拦下来是对的，但要能查到「用户点了、被守卫挡了」，不是没反应
          console.info('[图片标注] 标注中忽略图片点击', { key: item.key })
          return
        }
        if (item.type === 'image' && item.key && onInlineImageAnnotate) {
          onInlineImageAnnotate({ key: item.key, src: item.url ?? item.src, name: item.name })
          return
        }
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
          anchor,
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
        editorRef.current?.updateAttachment(key, { status: 'uploading' })
        void uploadInlineOne(key)
        return true
      },
      onRemoved: (key: string) => {
        inlineControllersRef.current.get(key)?.abort()
        inlineControllersRef.current.delete(key)
        inlineFilesRef.current.delete(key)
        inlineActiveRef.current.delete(key)
        inlineFailedRef.current.delete(key)
        pendingKeysRef.current.delete(key)
        syncInlineCounts()
        onInlineImageRemoved?.(key)
      },
      // 替换期间也算「在途」：否则对账插件会把正在替换的节点当成对不上上传表，标成失败
      isLiveUpload: (key: string) =>
        inlineActiveRef.current.has(key) || replacingKeysRef.current.has(key),
    }

    useImperativeHandle(ref, () => ({
      appendText: (text: string) => {
        editorRef.current?.appendText(text)
      },
      // 分享路径只把 ≤10 MiB 的文件读成 File 交进来；大文件直接进队列，不经过编辑器。
      attachSharedFiles: async (files: File[]) => {
        if (files.length === 0) return
        await uploadInline(files, { original: false })
      },
      insertImageAndUpload,
      insertPendingImage,
      insertReadyImage,
      ensureReadyImage,
      uploadPendingImage,
      replaceInlineImage,
      removeAttachment,
      insertMention: (agentId: number, label?: string) => {
        editorRef.current?.insertMention(agentId, label)
      },
      insertUserMention: (userId: number, label?: string) => {
        editorRef.current?.insertUserMention(userId, label)
      },
      consumeMentionTrigger: () => {
        editorRef.current?.consumeMentionTrigger?.()
      },
      getMentionedAgentIds: () => editorRef.current?.getMentionedAgentIds?.() ?? [],
      focus: () => {
        editorRef.current?.focus()
      },
      blur: () => {
        // 只收起自己的输入焦点：不能把焦点在别处（如弹层输入框）的 activeElement 也 blur 掉
        const active = document.activeElement
        if (active instanceof HTMLElement && active.closest('.ProseMirror')) active.blur()
      },
    }))

    // ── Rendering ──

    const hasAttachments =
      attachments.length > 0 ||
      uploadingAttachments.length > 0 ||
      failedUploads.length > 0 ||
      taskLargeFiles.length > 0

    return (
      <div
        className={cn('relative', fillHeight && 'flex h-full min-h-0 flex-col')}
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
                      <span className="text-[9px] text-[#888]">{formatBytes(att.size)}</span>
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
                    {formatBytes(att.loaded)}/{formatBytes(att.size)}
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
                    {formatBytes(att.loaded)}/{formatBytes(att.size)}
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
            {failedUploads.map((failed) => {
              // 和大文件上传卡同一模式：只报状态，操作都在点开后的详情层里。
              const Icon = getFileIcon(failed.file.name)
              return (
                <button
                  key={failed.id}
                  type="button"
                  onClick={() => setFailedSheetId(failed.id)}
                  disabled={disabled}
                  aria-label={`查看上传：${failed.file.name}`}
                  className="relative flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-red-200 bg-red-50"
                >
                  {failed.preview ? (
                    <img
                      src={failed.preview}
                      alt=""
                      className="absolute inset-0 h-full w-full object-cover"
                    />
                  ) : (
                    <Icon size={22} className="text-red-400" aria-hidden />
                  )}
                  <span className="absolute inset-x-0 bottom-0 bg-white/90 py-0.5 text-center text-[9px] leading-[11px] text-[#9f2d24]">
                    失败
                  </span>
                </button>
              )
            })}
            {taskLargeFiles.map((job) => (
              <LargeFileUploadCard
                key={job.id}
                job={job}
                onOpen={() => setLargeSheetJobId(job.id)}
              />
            ))}
          </div>
        )}
        {belowAttachments}

        {/* Editor */}
        <div
          className={cn(
            'pt-1 pb-1',
            fillHeight &&
              'min-h-0 flex-1 overflow-hidden [&_.mention-editor-wrapper]:h-full [&_.mention-editor-wrapper>div]:h-full [&_.mention-editor-content]:h-full [&_.mention-editor-content]:max-h-none',
          )}
        >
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

        {aboveToolbar}

        {/* Action bar */}
        <div className="flex items-center justify-between pt-1 pb-1">
          <div className="flex items-center gap-3">
            {leadingActions}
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
            {onScreenshot && (
              <button
                type="button"
                // 不抢焦点：编辑器一旦失焦，键盘会收、内容区跟着长高，
                // 而截图用的 rect 是点击那一刻量的 —— 量的是矮布局、截的是高布局就会裁错。
                // 撤销 / 完成 / 关闭同一条处理。
                onMouseDown={(event) => event.preventDefault()}
                onClick={onScreenshot}
                disabled={disabled || annotating}
                className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
                title="图片标注"
              >
                <ImageAnnotateIcon size={22} />
              </button>
            )}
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
          // 双 tab（凭证 / 临时）+ 搜索 + 分组：富选择器，桌面走 512 内容对话框。
          desktopDialog
        />

        {inlineAttachments && pendingUpload !== null && (
          <ImageUploadSheet
            open
            files={pendingUpload}
            onCancel={cancelPendingUpload}
            onUpload={confirmPendingUpload}
          />
        )}

        {inlineAttachments && pendingLargeFiles !== null && (
          <LargeFileUploadConfirmSheet
            open
            files={pendingLargeFiles}
            onCancel={cancelLargeUpload}
            onConfirm={confirmLargeUpload}
          />
        )}

        {inlineAttachments && largeSheetJob && (
          <LargeFileUploadSheet
            open
            job={largeSheetJob}
            onClose={() => setLargeSheetJobId(null)}
            onCancel={() => handleCancelLargeJob(largeSheetJob.id)}
            onResume={() => resumeLargeFile(largeSheetJob.id)}
            onRetry={() => retryLargeFile(largeSheetJob.id)}
          />
        )}

        {failedSheetJob && (
          <Modal
            open
            onOpenChange={(next) => {
              if (!next) setFailedSheetId(null)
            }}
            variant="content"
            title="上传附件"
            bodyClassName="px-6 pt-4 pb-6"
            footer={
              <>
                <Button
                  size="lg"
                  onClick={() => {
                    void retryUpload(failedSheetJob)
                    setFailedSheetId(null)
                  }}
                >
                  重新上传
                </Button>
                <Button
                  variant="secondary"
                  size="lg"
                  onClick={() => {
                    cacheFailed((current) =>
                      current.filter((item) => item.id !== failedSheetJob.id),
                    )
                    setFailedSheetId(null)
                  }}
                >
                  移除
                </Button>
              </>
            }
          >
            <div className="rounded-lg bg-[#F8F8F8] px-3 py-2.5">
              <div className="break-all text-[13px] leading-5 text-[#1f2937]">
                {failedSheetJob.file.name}
              </div>
              <div className="mt-0.5 text-[12px] leading-5 text-[#667085]">
                {formatBytes(failedSheetJob.file.size)}
              </div>
              <div className="mt-1 break-all text-[12px] leading-5 text-[#9f2d24]">
                上传失败：{failedSheetJob.error ?? '未知错误'}
              </div>
            </div>
            {failedSheetJob.preview && (
              <img
                src={failedSheetJob.preview}
                alt=""
                className="mt-3 max-h-40 rounded-lg object-contain"
              />
            )}
          </Modal>
        )}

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
