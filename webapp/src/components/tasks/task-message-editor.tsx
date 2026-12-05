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

import { ImagePlus, KeyRound, Library, Paperclip, X } from 'lucide-react'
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
import { InlineAttachmentUploadSheet } from '@/components/tasks/inline-attachment-upload-sheet.js'
import {
  bindInlineEditor,
  dropInlineEntry,
  hasInlineEntry,
  type InlineUploadSnapshot,
  prepareInlineGroup,
  readInlineGroup,
  registerInlineUpload,
  releaseInlineGroupEditor,
  removeInlineEntry,
  restoreMissingInlineEntries,
  setInlineAnchor,
  setInlineFile,
  setInlinePreview,
  startInlineUpload,
  subscribeInlineGroup,
  supersedeInlineEntry,
} from '@/components/tasks/inline-attachment-upload-store.js'
import { LargeFileUploadCard } from '@/components/tasks/large-file-upload-card.js'
import {
  LargeFileUploadConfirmSheet,
  LargeFileUploadSheet,
} from '@/components/tasks/large-file-upload-sheet.js'
import {
  PASTE_CREDENTIAL_NAME,
  TemporaryCredentialForm,
} from '@/components/tasks/temporary-credential-form.js'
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
  /** 插入一张只显示本地预览的图片节点（暂不上传，等标注完成）；返回 key */
  insertPendingImage: (file: File, preview?: string) => string | null
  /** 按 canonical 引用插入一张已就绪的图片节点（预览入口，不上传）；返回 key */
  insertReadyImage: (ref: string, name: string, preview?: string) => string | null
  /** 预览入口：已有同一 canonical 引用的图就复用，否则插入；返回 key + 是否新建 */
  ensureReadyImage: (
    ref: string,
    name: string,
    preview?: string,
  ) => { key: string; created: boolean } | null
  /** 上传 pending 节点的原图（没画标注直接完成）；成功返回 true */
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
  focus: (options?: { atEnd?: boolean }) => void
}

const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024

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
  /**
   * 暂存附件（附件条）。只有任务评论输入区的「临时凭证」还用这条通道；
   * 图片 / 文件走内联附件（inlineAttachments），不再进这里。
   */
  attachments?: TaskDraftAttachment[]
  /** Called when attachments change (functional-safe: always use ref internally) */
  onAttachmentsChange?: (attachments: TaskDraftAttachment[]) => void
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
  /** 点内联项时打开预览（任务详情页传入现有 handlePreviewRequest） */
  onAttachmentPreview?: AttachmentPreviewRequestHandler
  /** 大文件上传完成后没有挂载编辑器时，把引用写进这个任务的持久化草稿 */
  draftStore?: TaskDraftStore
  /** 工具栏最左侧的自定义动作（创建层的 @ 成员） */
  leadingActions?: React.ReactNode
  /** 撑满父容器高度（桌面右栏整页的创建层用）；默认随内容高度 */
  fillHeight?: boolean
  /** 卸载时不让上传中止：创建层 / 任务评论离开页面后仍在后台传 */
  persistUploads?: boolean
  /**
   * 内联附件的分组键（评论 `comment:<scope>:<taskId>`、创建层 `create:<userId>`、
   * 编辑页 `edit:<taskId>`）：同一键的占位共用一个上传登记表。
   */
  uploadCacheKey?: string
  /**
   * 插入引用 / 附件后把焦点交还编辑器。
   *
   * 创建层 opt-in（创建是一次写作，选完接着写）；默认 false，保持评论现状
   * （触摸设备选完引用不回焦，避免浏览时才点开选择器的用户被弹出键盘）。
   */
  focusAfterInsert?: boolean
}

export const TaskMessageEditor = forwardRef<TaskMessageEditorRef, TaskMessageEditorProps>(
  function TaskMessageEditor(
    {
      text,
      onTextChange,
      placeholder = '输入评论...',
      taskId,
      allowTemporaryCredentials = false,
      attachments = [],
      onAttachmentsChange,
      disabled = false,
      allowedCategories,
      repoId,
      teamId,
      children,
      onTriggerMention,
      onUploadingChange,
      onSubmitShortcut,
      belowAttachments,
      onScreenshot,
      annotating = false,
      onInlineImageAnnotate,
      onInlineImageRemoved,
      onAttachmentPreview,
      draftStore,
      leadingActions,
      fillHeight = false,
      persistUploads = false,
      uploadCacheKey,
      focusAfterInsert = false,
    },
    ref,
  ) {
    const imageInputRef = useRef<HTMLInputElement>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const temporaryCredentialInputRef = useRef<HTMLInputElement>(null)
    const editorRef = useRef<MentionEditorRef>(null)
    const attachmentsRef = useRef(attachments)
    const nextUploadIdRef = useRef(0)

    // Keep ref in sync
    attachmentsRef.current = attachments
    // 选中的图片里有 >1MiB 的 JPEG/PNG 时，先弹 sheet；确认前不插入、不上传
    const [pendingUpload, setPendingUpload] = useState<File[] | null>(null)
    const sheetSubmittingRef = useRef(false)
    // >10 MiB 的文件先确认存到执行者电脑；确认后才进上传队列
    const [pendingLargeFiles, setPendingLargeFiles] = useState<File[] | null>(null)
    /** 同一次选择里小图先弹压缩确认时，大文件等这个抽屉关掉再确认，避免两层抽屉叠着 */
    const deferredLargeFilesRef = useRef<File[]>([])
    const [largeSheetJobId, setLargeSheetJobId] = useState<string | null>(null)
    // 分类 / 解码探测是 async 的：占位还没插进去前也要算「上传中」，否则发送快捷键会抢跑。
    const [inlinePreparing, setInlinePreparing] = useState(0)

    // ── 内联附件：上传登记表（模块级，按草稿键分组；三处输入区共用）──
    const inlineActionsRef = useRef<InlineAttachmentActions | null>(null)
    // 标注替换期间：节点正在换图，别让对账插件把它判成「对不上上传表」
    const replacingKeysRef = useRef(new Set<string>())
    // 只显示本地预览、还没上传的图（截图 → 标注期间）：File 留在这里，完成标注时才上传
    const pendingFilesRef = useRef(new Map<string, File>())
    const [pendingRenderCount, setPendingRenderCount] = useState(0)
    const inlineGroupKey = uploadCacheKey ?? `comment:anon:${taskId ?? 'local'}`
    const [inlineSnapshot, setInlineSnapshot] = useState<InlineUploadSnapshot>({
      entries: [],
      uploading: 0,
      failed: 0,
    })
    // 点开的上传详情层：进度 / 原始错误 + 取消 / 重试 / 移除
    // 同时记节点上的文件名：登记表里没有这一项时（撤销恢复的旧占位）兜底显示
    const [detailTarget, setDetailTarget] = useState<{ key: string; name: string } | null>(null)

    // ── 大文件上传（模块级 store；切任务/切页面不中断）──
    const largeFileJobs = useStore(useLargeFileUploadStore, (state) => state.jobs)
    const enqueueLargeFiles = useLargeFileUploadStore((state) => state.enqueue)
    const cancelLargeFile = useLargeFileUploadStore((state) => state.cancel)
    const resumeLargeFile = useLargeFileUploadStore((state) => state.resume)
    const retryLargeFile = useLargeFileUploadStore((state) => state.retry)
    const setVisibleTask = useLargeFileUploadStore((state) => state.setVisibleTask)

    const taskLargeFiles = useMemo(
      () =>
        taskId
          ? Object.values(largeFileJobs).filter(
              (job) => job.taskId === taskId && job.status !== 'ready',
            )
          : [],
      [largeFileJobs, taskId],
    )
    const largeSheetJob = largeSheetJobId ? largeFileJobs[largeSheetJobId] : undefined

    // 挂载期间登记「完成后追加到编辑器末尾」；卸载后回落到持久化草稿。
    useEffect(() => {
      if (!taskId) return
      return registerLargeFileDraftInserter(taskId, ({ ref, name }) => {
        const editor = editorRef.current
        if (!editor) return false
        editor.appendWorkfileRef(ref, name)
        return true
      })
    }, [taskId])

    // 这个任务的卡片可见时失败不再弹 toast；离开任务页才提示一次。
    useEffect(() => {
      if (!taskId) return
      setVisibleTask(taskId)
      return () => setVisibleTask(null)
    }, [taskId, setVisibleTask])

    // 任务完成（ready 后等插入草稿）或 job 被移除时，抽屉跟着关掉。
    useEffect(() => {
      const job = largeSheetJobId ? largeFileJobs[largeSheetJobId] : undefined
      if (largeSheetJobId && (!job || job.status === 'ready')) setLargeSheetJobId(null)
    }, [largeFileJobs, largeSheetJobId])

    // 登记表订阅：上传中 / 失败的数量决定是否挡住发送，也决定要不要显示占位
    useEffect(() => {
      prepareInlineGroup(inlineGroupKey, { persist: persistUploads, taskId })
      const sync = () => setInlineSnapshot(readInlineGroup(inlineGroupKey))
      sync()
      return subscribeInlineGroup(inlineGroupKey, sync)
    }, [inlineGroupKey, persistUploads, taskId])

    // 编辑器挂载后把在途 / 失败 / 待接走的条目按原位置插回来
    useEffect(() => {
      if (!editorRef.current) return
      const unbind = bindInlineEditor(inlineGroupKey, {
        insertPlaceholders: (entries, options) => {
          const editor = editorRef.current
          if (!editor) return
          for (const entry of entries) {
            editor.insertAttachmentPlaceholders(
              [
                {
                  key: entry.key,
                  name: entry.name,
                  type: entry.type,
                  preview: entry.preview,
                  status: entry.status,
                  src: entry.src,
                },
              ],
              options,
            )
          }
        },
        updateAttachment: (key, patch) => {
          editorRef.current?.updateAttachment(key, patch)
        },
        removeAttachment: (key) => {
          editorRef.current?.removeAttachment?.(key)
        },
      })
      return () => {
        unbind()
        releaseInlineGroupEditor(inlineGroupKey)
      }
    }, [inlineGroupKey])

    // 正文异步到位（草稿水合 / 切换任务）时编辑器会重设内容，占位会跟着消失：
    // 这里把登记表里还缺的条目补回去，不会重复插已经存在的。
    // biome-ignore lint/correctness/useExhaustiveDependencies: text 只当「正文被重设过」的触发信号，补插逻辑本身不读它
    useEffect(() => {
      const editor = editorRef.current
      if (!editor) return
      // 编辑器实现没有查询能力时不补插：宁可少插一次，也不能重复插
      if (typeof editor.getAttachment !== 'function') return
      restoreMissingInlineEntries(
        inlineGroupKey,
        {
          insertPlaceholders: (entries, options) => {
            for (const entry of entries) {
              editor.insertAttachmentPlaceholders(
                [
                  {
                    key: entry.key,
                    name: entry.name,
                    type: entry.type,
                    preview: entry.preview,
                    status: entry.status,
                    src: entry.src,
                  },
                ],
                options,
              )
            }
          },
          updateAttachment: (key, patch) => editor.updateAttachment(key, patch),
          removeAttachment: (key) => editor.removeAttachment?.(key),
        },
        (entryKey) => editor.getAttachment(entryKey) !== null,
      )
    }, [text, inlineGroupKey])

    useEffect(() => {
      // 上传中 / 失败都挡住发送：失败没处理就发出去，附件会静默丢。
      // 大文件不挡（现有行为），传完落正文末尾。
      // pending（截图进标注、还没上传的图）也要挡：没有 src 的节点发送时会被序列化丢掉
      const blocked =
        inlineSnapshot.uploading > 0 ||
        inlineSnapshot.failed > 0 ||
        inlinePreparing > 0 ||
        pendingRenderCount > 0 ||
        pendingUpload !== null
      onUploadingChange?.(Boolean(blocked))
    }, [
      inlinePreparing,
      inlineSnapshot.failed,
      inlineSnapshot.uploading,
      onUploadingChange,
      pendingRenderCount,
      pendingUpload,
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

    /**
     * 小附件：先登记、再插占位、最后上传。
     *
     * 顺序不能反——对账插件在插入那次事务里就会检查「uploading 但登记表没有 → 标失败」。
     * 占位插好后用户就能继续打字；上传并发、进度、失败都交给登记表。
     */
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
          const entries = classified.map(({ file, type }) =>
            registerInlineUpload(inlineGroupKey, { name: file.name, type, file }),
          )

          // 评论：不抢焦点（从工具栏选文件时键盘本来收着，插入不该弹）；
          // 创建层 focusAfterInsert：插完回编辑器，接着写。
          editor.insertAttachmentPlaceholders(
            entries.map((entry) => ({
              key: entry.key,
              name: entry.name,
              type: entry.type,
              preview: entry.preview,
              status: entry.status,
            })),
            { focus: focusAfterInsert },
          )

          // 小图先挂本地缩略图，不等上传完成
          for (const entry of entries) {
            const file = entry.file
            if (entry.type !== 'image' || !file) continue
            if (file.size > MAX_IMAGE_PREVIEW_BYTES) continue
            void readImagePreview(file).then((preview) => {
              if (!preview) return
              setInlinePreview(inlineGroupKey, entry.key, preview)
              editorRef.current?.updateAttachment(entry.key, { preview })
            })
          }

          // 压缩和上传流水线：每张压完就交给登记表（登记表限并发 2），避免多张 4K 同时解码。
          let compressionFailed = false
          const queue = [...entries]
          const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
            for (;;) {
              const entry = queue.shift()
              if (!entry) break
              const file = entry.file
              if (entry.type === 'image' && file && !original && shouldCompressImage(file)) {
                const result = await compressImageForUpload(file)
                if (result.failed) compressionFailed = true
                if (result.file !== file) {
                  // 压缩可能把 PNG 改成 JPG：名字和大小先跟着换，上传完成再用 Server 文件名校准。
                  setInlineFile(inlineGroupKey, entry.key, result.file)
                  editorRef.current?.updateAttachment(entry.key, { name: result.file.name })
                }
              }
              startInlineUpload(inlineGroupKey, entry.key)
            }
          })
          await Promise.all(workers)
          if (compressionFailed) toast.error('部分图片压缩失败，已上传原图')
        } finally {
          setInlinePreparing((count) => count - 1)
        }
      },
      [focusAfterInsert, inlineGroupKey],
    )

    /** 插入一张图片占位并后台上传；返回节点 key（占位已插入），失败返回 null */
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
        const entry = registerInlineUpload(inlineGroupKey, {
          name: file.name,
          type: 'image',
          file,
          preview: preview ?? null,
        })
        // 截图后马上进标注页：不抢焦点，否则键盘会把内容区压小
        editor.insertAttachmentPlaceholders(
          [
            {
              key: entry.key,
              name: entry.name,
              type: entry.type,
              preview: entry.preview,
              status: entry.status,
            },
          ],
          { focus: false },
        )
        if (!preview) {
          // 调用方（截图入口）已经为同一张图读过 dataURL 时直接复用，不再读第二遍
          void readImagePreview(file).then((next) => {
            if (!next) return
            setInlinePreview(inlineGroupKey, entry.key, next)
            editorRef.current?.updateAttachment(entry.key, { preview: next })
          })
        }
        startInlineUpload(inlineGroupKey, entry.key)
        return entry.key
      },
      [inlineGroupKey],
    )

    /** 只显示本地预览的图（截图 → 标注期间）：先不上传，完成标注后再传 */
    const insertPendingImage = useCallback((file: File, preview?: string): string | null => {
      const editor = editorRef.current
      if (!editor) {
        toast.error('输入区未就绪，请稍后重试')
        return null
      }
      if (file.size > ATTACHMENT_UPLOAD_MAX_BYTES) {
        toast.error(attachmentTooLargeMessage())
        return null
      }
      const key = `inline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      pendingFilesRef.current.set(key, file)
      setPendingRenderCount(pendingFilesRef.current.size)
      // 插在末尾：标注页关掉后图就在正文最后
      editor.insertAttachmentPlaceholders(
        [{ key, name: file.name, type: 'image', preview: preview ?? null, status: 'pending' }],
        { focus: false, atEnd: true },
      )
      if (!preview) {
        // 调用方（截图入口）已经为同一张图读过 dataURL 时直接复用，不再读第二遍
        void readImagePreview(file).then((next) => {
          if (!next) return
          editorRef.current?.updateAttachment(key, { preview: next })
        })
      }
      return key
    }, [])

    /** 按 canonical 引用插入一张已就绪的图片节点（预览入口），不上传 */
    const insertReadyImage = useCallback(
      (ref: string, name: string, preview?: string): string | null => {
        const editor = editorRef.current
        if (!editor) {
          toast.error('输入区未就绪，请稍后重试')
          return null
        }
        const key = `inline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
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

    /** 预览入口：已有同一 canonical 引用的图就复用，否则插入 */
    const ensureReadyImage = useCallback(
      (ref: string, name: string, preview?: string): { key: string; created: boolean } | null => {
        const editor = editorRef.current
        if (!editor) {
          toast.error('输入区未就绪，请稍后重试')
          return null
        }
        const existing = editor.findAttachmentKeyBySrc(ref)
        // 复用已有节点时不要改 name / preview：它可能已经是上一次的标注图，
        // 改回原图会让缩略图和评论里的实际附件不一致。
        if (existing) return { key: existing, created: false }
        const key = insertReadyImage(ref, name, preview)
        return key ? { key, created: true } : null
      },
      [insertReadyImage],
    )

    /** pending 图上传原图（没画标注直接完成）；成功返回 true */
    const uploadPendingImage = useCallback(
      async (key: string, signal?: AbortSignal): Promise<boolean> => {
        const file = pendingFilesRef.current.get(key)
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
          pendingFilesRef.current.delete(key)
          setPendingRenderCount(pendingFilesRef.current.size)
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
          // 失败留在 pending：节点只显示本地图，具体原因由这里 toast 一次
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
        const wasPending = pendingFilesRef.current.has(key)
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
          // 成功：这张节点从此显示标注图，原图那次上传的结果作废
          if (wasPending) {
            pendingFilesRef.current.delete(key)
            setPendingRenderCount(pendingFilesRef.current.size)
          } else {
            supersedeInlineEntry(inlineGroupKey, key)
          }
          editorRef.current?.updateAttachment(key, {
            status: 'ready',
            src: result.attachmentRef,
            // 名字跟着文件走：调用方传的是「-标注」文件，这里不再写死
            name: file.name,
            // preview 是插入时生成的原始截图 data URL；不清掉，缩略图和再次标注都会用回原图
            preview: null,
          })
          return true
        } catch (err) {
          if (signal?.aborted) return false
          if ((err as { code?: string }).code === 'ReadOnlyAccount') {
            console.error('[图片标注] 只读账号拒绝上传标注图:', err)
            return false
          }
          console.error('[TaskMessageEditor] Replace inline image failed:', err)
          // 失败保留标注页（调用方据此不解散），用户可再点一次完成。
          if (wasPending) {
            // pending：原图本就没上传，失败必须留在 pending，不能变成无 src 的 ready
            editorRef.current?.updateAttachment(key, { status: 'pending' })
          } else {
            // 不 abort 原图上传：它是这张图此刻唯一的 src 来源。
            // 三态回落：还在传 → uploading；已就绪 → ready；原图也失败 → failed
            // （否则会出现「ready 但没有 src」，发送时被序列化静默丢掉）。
            const entry = readInlineGroup(inlineGroupKey).entries.find((item) => item.key === key)
            editorRef.current?.updateAttachment(key, { status: entry?.status ?? 'failed' })
          }
          toast.error(errorText(err))
          return false
        } finally {
          replacingKeysRef.current.delete(key)
        }
      },
      [inlineGroupKey, taskId],
    )

    /** 按 key 删除节点（取消本次新建的图 / 详情层移除） */
    const removeAttachment = useCallback(
      (key: string) => {
        if (pendingFilesRef.current.delete(key)) {
          setPendingRenderCount(pendingFilesRef.current.size)
        }
        if (hasInlineEntry(inlineGroupKey, key)) {
          // 登记表里的项：中止上传、释放 File、删节点一起收拾
          removeInlineEntry(inlineGroupKey, key)
          return
        }
        editorRef.current?.removeAttachment?.(key)
      },
      [inlineGroupKey],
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
      [taskId, uploadInline],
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

    // 插入引用后把焦点交还输入框：桌面否则 Ctrl/⌘+Enter 收不到；
    // 手机端默认保持现状（不主动回焦），创建层用 focusAfterInsert 反过来。
    const focusEditorAfterPicker = useCallback(() => {
      if (isTouchPrimary() && !focusAfterInsert) return
      editorRef.current?.focus()
    }, [focusAfterInsert])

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
      onOpenDetail: (key: string) => {
        const attrs = editorRef.current?.getAttachment(key)
        setDetailTarget({ key, name: attrs?.name ?? '' })
      },
      onRemoved: (key: string) => {
        // 退格 / 清空：中止在途请求、释放 File
        if (pendingFilesRef.current.delete(key)) {
          setPendingRenderCount(pendingFilesRef.current.size)
        }
        dropInlineEntry(inlineGroupKey, key)
        onInlineImageRemoved?.(key)
      },
      onAnchored: (key: string, anchor: number) => {
        // 每次文档事务后回写位置：卸载后回来按它插回原位置
        setInlineAnchor(inlineGroupKey, key, anchor)
      },
      // 替换期间也算「在途」：否则对账插件会把正在替换的节点当成对不上上传表，标成失败
      isLiveUpload: (key: string) =>
        hasInlineEntry(inlineGroupKey, key) ||
        replacingKeysRef.current.has(key) ||
        pendingFilesRef.current.has(key),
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
      focus: (options) => {
        editorRef.current?.focus(options)
      },
      blur: () => {
        // 只收起自己的输入焦点：不能把焦点在别处（如弹层输入框）的 activeElement 也 blur 掉
        const active = document.activeElement
        if (active instanceof HTMLElement && active.closest('.ProseMirror')) active.blur()
      },
    }))

    // ── Rendering ──

    const hasAttachments = attachments.length > 0 || taskLargeFiles.length > 0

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
            inlineAttachments={{ actions: inlineActionsRef }}
          />
        </div>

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

        {/* 三个上传层常驻、由开关驱动关闭：关闭瞬间卸载会吞掉抽屉的收起动画。 */}
        <ImageUploadSheet
          open={pendingUpload !== null}
          files={pendingUpload ?? []}
          onCancel={cancelPendingUpload}
          onUpload={confirmPendingUpload}
        />

        <LargeFileUploadConfirmSheet
          open={pendingLargeFiles !== null}
          files={pendingLargeFiles ?? []}
          onCancel={cancelLargeUpload}
          onConfirm={confirmLargeUpload}
        />

        <LargeFileUploadSheet
          open={largeSheetJob != null}
          job={largeSheetJob ?? null}
          onClose={() => setLargeSheetJobId(null)}
          onCancel={() => {
            if (largeSheetJob) handleCancelLargeJob(largeSheetJob.id)
          }}
          onResume={() => {
            if (largeSheetJob) resumeLargeFile(largeSheetJob.id)
          }}
          onRetry={() => {
            if (largeSheetJob) retryLargeFile(largeSheetJob.id)
          }}
        />

        <InlineAttachmentUploadSheet
          groupKey={inlineGroupKey}
          entryKey={detailTarget?.key ?? null}
          nodeName={detailTarget?.name}
          onRemoveNode={() => {
            if (detailTarget) editorRef.current?.removeAttachment?.(detailTarget.key)
          }}
          onClose={() => setDetailTarget(null)}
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
