/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）+ Workflow 操作
 * Row 2-3: TaskMessageEditor（共享编辑器 + 附件预览 + 操作按钮）
 *
 * 使用 TaskMessageEditor 共享组件复用详情页输入能力。
 */

import {
  ClipboardCheck,
  Hammer,
  Loader2,
  type LucideIcon,
  Pause,
  Play,
  Send,
  Undo2,
  UserPlus,
  X,
} from 'lucide-react'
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
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types.js'
import { annotatedFileName, getCredentialMarkdown } from '@/components/tasks/attachment-utils.js'
import { ImageAnnotation, type ImageAnnotationHandle } from '@/components/tasks/image-annotation.js'
import {
  captureContentRegion,
  ScreenshotUnsupportedError,
} from '@/components/tasks/screenshot-capture.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'
import {
  clearUploadCache,
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { isTeamVisibleHuman } from '@/components/tasks/task-owner-sheet.js'
import { PASTE_CREDENTIAL_NAME } from '@/components/tasks/temporary-credential-form.js'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'
import { Button } from '@/components/ui'
import { useIsDesktop } from '@/hooks/use-media-query'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { errorText } from '@/lib/sdk'
import { ATTACHMENT_UPLOAD_MAX_BYTES } from '@/lib/sdk/modules/attachment.js'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import {
  mergeMentionedAgentChanges,
  pruneOrphanRoleChanges,
  sameAgentIds,
} from '@/lib/task-agent-changes'
import {
  agentChangeConflictsWith,
  agentChangesEqual,
  toggleMentionedAgentRole,
} from '@/lib/task-agent-changes.js'
import { isTaskRunning } from '@/lib/task-state.js'
import type { AnyWorkflowStage, WorkflowAction } from '@/lib/task-workflow.js'
import { pushOverlayBackHandler } from '@/navigation/overlay-back.js'
import { getAccountScope } from '@/services/account-scope.js'
import { getClient } from '@/services/agent-client.js'
import { type AgentConfig, isEligibleAgent } from '@/services/agent-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useCredentialStore } from '@/services/credential-store.js'
import {
  contentUriSource,
  normalizeSharedSize,
  type UploadSource,
} from '@/services/large-file-source.js'
import { useLargeFileUploadStore } from '@/services/large-file-upload-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { readSharedItem } from '@/services/share-target-native.js'
import type { PendingTaskShare, SharedItem } from '@/services/share-target-store.js'
import { handOffTaskShare } from '@/services/share-target-store.js'
import {
  getTaskDraftStore,
  type TaskDraftAttachment,
  type TaskDraftStore,
  useTaskDraftStore,
} from '@/services/task-draft-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useUserStore } from '@/services/user-store.js'
import { bytesToBase64 } from '@/utils/credential-files'
import { isTouchPrimary } from '@/utils/platform'
import { hasVisibleDialog } from '@/utils/visible-dialog'

export interface TaskInputBarHandle {
  /** 用当前预览的图进入标注；图已在进入时插入评论输入框 */
  annotatePreviewImage: (item: { src: string; name: string; ref?: string }) => void
}

interface AnnotationState {
  key: string
  src: string
  name: string
  /** 截图 pending：只显示本地图，还没上传 */
  pending: boolean
  /** 本次标注新建的节点：取消时撤回；原来就有的节点不删 */
  created: boolean
}

interface TaskInputBarProps {
  taskId: number
  onSend: (
    content: string,
    workflowAction?: WorkflowAction,
    agentChanges?: TaskAgentChange[],
  ) => Promise<boolean>
  onCloseTask: () => void | Promise<void>
  onReopenTask: () => void
  onTrigger?: () => void
  sending: boolean
  isClosed: boolean
  isRecurring?: boolean
  hasSessions?: boolean
  sessionsLoaded?: boolean
  /** 触发中（API 调用中） */
  triggering?: boolean
  /** 关闭中（API 调用中） */
  closing?: boolean
  /** 重新打开中（API 调用中） */
  reopening?: boolean
  agents?: AgentConfig[]
  currentWorkflowStage?: AnyWorkflowStage
  privilegedMode?: boolean
  /** 任务所属代码库 ID（用于置灰当前代码库） */
  repoId?: number
  task?: TaskConfig
  /** 自动跟进开关（运行中任务在流程 sheet 内展示） */
  autoFollowUpEnabled?: boolean
  autoFollowUpPending?: boolean
  onToggleAutoFollowUp?: (enabled: boolean) => void
  /** 当前用户 id（用户候选排除自己用；测试环境可不传） */
  currentUserId?: number
  /** 点输入区里的内联图片 / 文件时打开预览（任务详情页传入现有 handlePreviewRequest） */
  onAttachmentPreview?: AttachmentPreviewRequestHandler
  /** 系统分享交接过来的内容：进入任务后写进输入框（任务详情页从交接 store 取出） */
  incomingShare?: PendingTaskShare | null
  /** 交接内容处理完（成功或部分失败）后通知上层清空，避免重复追加 */
  onIncomingShareConsumed?: () => void
}

/** 待发送操作 chip 的展示文案与图标 */
function describeAgentChange(
  change: TaskAgentChange,
  getAgentName: (id: number) => string,
): { icon: LucideIcon; label: string } {
  if (change.action === 'assign_role')
    return {
      icon: change.role === 'executor' ? Hammer : ClipboardCheck,
      label: `${getAgentName(change.toAgentId)} 设为${change.role === 'executor' ? '执行者' : '审查者'}`,
    }
  if (change.action === 'pause_agent')
    return { icon: Pause, label: `停用 ${getAgentName(change.agentId)}` }
  if (change.action === 'resume_agent')
    return { icon: Play, label: `恢复 ${getAgentName(change.agentId)}` }
  if (change.action === 'assign_agent')
    return { icon: UserPlus, label: `加入 ${getAgentName(change.agentId)}` }
  return { icon: X, label: `移除 ${getAgentName(change.agentId)}` }
}

export const TaskInputBar = forwardRef<TaskInputBarHandle, TaskInputBarProps>(function TaskInputBar(
  {
    taskId,
    onSend,
    onCloseTask,
    onReopenTask,
    onTrigger,
    sending,
    isClosed,
    isRecurring = false,
    hasSessions = false,
    sessionsLoaded = true,
    triggering = false,
    closing = false,
    reopening = false,
    agents = [],
    currentWorkflowStage = 'discussing',
    privilegedMode = false,
    repoId,
    task,
    autoFollowUpEnabled = false,
    autoFollowUpPending = false,
    onToggleAutoFollowUp,
    currentUserId,
    onAttachmentPreview,
    incomingShare = null,
    onIncomingShareConsumed,
  },
  ref,
) {
  const runtime = useOptionalAppRuntime()
  const isDesktop = useIsDesktop()
  const editorRef = useRef<TaskMessageEditorRef>(null)
  const annotationRef = useRef<ImageAnnotationHandle>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const [annotation, setAnnotation] = useState<AnnotationState | null>(null)
  const [annotationStrokes, setAnnotationStrokes] = useState(0)
  const [annotationSaving, setAnnotationSaving] = useState(false)
  const annotationSaveControllerRef = useRef<AbortController | null>(null)
  const [screenshotBusy, setScreenshotBusy] = useState(false)
  const consumedShareIdRef = useRef<string | null>(null)
  const screenshotBusyRef = useRef(false)
  // 标注浮层要正好盖住输入卡以上的区域：用输入卡的实测顶部定位，键盘弹起、安全区变化都跟着走。
  const [cardRect, setCardRect] = useState({ top: 0, left: 0, width: 0 })

  useEffect(() => {
    const el = cardRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      setCardRect({ top: rect.top, left: rect.left, width: rect.width })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    // 键盘开合靠 --app-height 改页面高度；visualViewport 事件在 WebView 里会滞后，
    // 直接盯这个变量的变化最可靠。
    const styleObserver = new MutationObserver(update)
    styleObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style'],
    })
    window.addEventListener('resize', update)
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    return () => {
      ro.disconnect()
      styleObserver.disconnect()
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [])

  const openAnnotation = useCallback((item: AnnotationState) => {
    setAnnotationStrokes(0)
    setAnnotation(item)
  }, [])

  /** 成功提交 / 删除后退出标注，不删节点 */
  const finishAnnotation = useCallback(() => {
    setAnnotation(null)
    setAnnotationStrokes(0)
  }, [])

  /**
   * 关闭 / 取消：用户随时可以关，不拦；在途保存一起中止。
   * 本次新建的节点撤回；原来就有的节点保留。
   */
  const cancelAnnotation = useCallback(() => {
    annotationSaveControllerRef.current?.abort()
    if (annotation?.created && annotation.key) {
      editorRef.current?.removeAttachment(annotation.key)
    }
    finishAnnotation()
  }, [annotation, finishAnnotation])

  const openInlineAnnotation = useCallback(
    (item: { key: string; src: string; name: string }) => {
      openAnnotation({ ...item, pending: false, created: false })
    },
    [openAnnotation],
  )

  const annotatePreviewImage = useCallback((item: { src: string; name: string; ref?: string }) => {
    setAnnotationStrokes(0)
    const ensured = item.ref
      ? editorRef.current?.ensureReadyImage(item.ref, item.name, item.src)
      : null
    if (!ensured) {
      // 菜单只对带 canonical 引用的托管图开放；这里兜底，避免打开一个没有节点的标注页
      toast.error('这张图暂时不能标注，请重试')
      return
    }
    setAnnotation({
      key: ensured.key,
      src: item.src,
      name: item.name,
      pending: false,
      created: ensured.created,
    })
  }, [])

  /** 输入框里的节点被删（X 或退格）：标注没有对象了，直接关；在途保存中止 */
  const handleInlineImageRemoved = useCallback(
    (key: string) => {
      if (annotation?.key !== key) return
      annotationSaveControllerRef.current?.abort()
      finishAnnotation()
    },
    [annotation, finishAnnotation],
  )

  useImperativeHandle(ref, () => ({ annotatePreviewImage }), [annotatePreviewImage])

  // 标注页是覆盖层：返回键由它先消费；关闭随时可用，不拦。
  useEffect(() => {
    if (!annotation) return
    return pushOverlayBackHandler(cancelAnnotation)
  }, [annotation, cancelAnnotation])

  // 标注页在最上层：Esc 先关标注，别让下面的预览把整层预览一起关掉。
  // 用 capture 抢在 usePreviewHistory 的 window keydown（bubble）之前。
  useEffect(() => {
    if (!annotation) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return
      // 缩放比例菜单等弹层开着时，Esc 只关弹层，不动标注（否则笔画全丢）。
      if (hasVisibleDialog()) return
      event.preventDefault()
      event.stopPropagation()
      cancelAnnotation()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [annotation, cancelAnnotation])

  // 组件卸载时中止标注保存，避免 detached 编辑器收到结果
  useEffect(() => () => annotationSaveControllerRef.current?.abort(), [])

  const handleScreenshot = useCallback(async () => {
    // 并发守卫：连点两次会插两张、第二个标注页盖掉第一个（静默丢笔画）
    if (annotationSaving || screenshotBusyRef.current) return
    screenshotBusyRef.current = true
    setScreenshotBusy(true)
    try {
      // 不碰输入法：截图链路里没有任何 blur / focus，键盘开着就按开着的样子截（所见即所得），
      // 标注页打开时键盘状态保持原样；位置不够时用户自己收键盘。
      const { file, preview } = await captureContentRegion()
      const key = editorRef.current?.insertPendingImage(file, preview)
      if (!key) return
      openAnnotation({ key, src: preview, name: file.name, pending: true, created: true })
    } catch (err) {
      // 截图/进标注失败：只弹 toast 的话事后无从查起
      console.error('[图片标注] 截图或进入标注失败', err)
      // 预览里读不到内容（跨域 iframe）：这是已知的不可用，按原话提示，不套「图片标注失败」
      if (err instanceof ScreenshotUnsupportedError) {
        toast.error(errorText(err))
      } else {
        toast.error(errorText(err, '图片标注失败'))
      }
    } finally {
      screenshotBusyRef.current = false
      setScreenshotBusy(false)
    }
  }, [annotationSaving, openAnnotation])

  const handleAnnotationDone = useCallback(async () => {
    if (!annotation || annotationSaving) return
    // 先进入「保存中」再干活：合成一张 2K 图在低端 WebView 上有几百毫秒，
    // 状态放到后面会让按钮看起来没反应。
    const controller = new AbortController()
    annotationSaveControllerRef.current = controller
    setAnnotationSaving(true)
    try {
      if (annotationStrokes === 0) {
        if (annotation.pending) {
          const ok = await editorRef.current?.uploadPendingImage(annotation.key, controller.signal)
          if (controller.signal.aborted) return
          if (ok) finishAnnotation()
          return
        }
        finishAnnotation()
        return
      }
      const blob = await annotationRef.current?.toBlob()
      if (controller.signal.aborted) return
      if (!blob) {
        // 原因由 toBlob 内部记（图没解码 / 没 context / 编码失败各一行），这里只给用户提示，
        // 避免同一次失败在两处各写一半、日志里对不上号
        toast.error('标注图生成失败')
        return
      }
      // 标注图是新附件：名字带 -标注，再标注递增（-标注2 / -标注3）。
      // 沿用原名会让新旧两个附件同名，Agent 会当成同一张图。
      const file = new File([blob], annotatedFileName(annotation.name), { type: 'image/jpeg' })
      const ok = await editorRef.current?.replaceInlineImage(
        annotation.key,
        file,
        controller.signal,
      )
      if (controller.signal.aborted) return
      if (ok) finishAnnotation()
    } finally {
      if (annotationSaveControllerRef.current === controller) {
        annotationSaveControllerRef.current = null
      }
      setAnnotationSaving(false)
    }
  }, [annotation, annotationSaving, annotationStrokes, finishAnnotation])

  /** 打开流程面板那一刻，输入框是否持有焦点（决定手机端关闭后要不要回焦、弹键盘）。 */
  const editorHadFocusRef = useRef(false)
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [workflowSheetOpen, setWorkflowSheetOpen] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const [isSendingTemporaryCredentials, setIsSendingTemporaryCredentials] = useState(false)
  const isUploadingRef = useRef(false)

  // Sync uploading state to ref for defensive checks (avoids React re-render race)
  const handleUploadingChange = useCallback((v: boolean) => {
    isUploadingRef.current = v
    setIsUploading(v)
  }, [])

  const [selectedWorkflowAction, setSelectedWorkflowAction] = useState<WorkflowAction | null>(null)

  // 草稿 store：真实 App 按「Server + 账号」建持久化 store；单测/独立预览没有 runtime 时退回内存 store
  const draftScope = runtime?.user ? getAccountScope(runtime.user.id) : null
  const mountedRef = useRef(true)
  useEffect(
    () => () => {
      mountedRef.current = false
    },
    [],
  )
  const draftStore: TaskDraftStore = useMemo(
    () => (draftScope ? getTaskDraftStore(draftScope) : useTaskDraftStore),
    [draftScope],
  )
  // 评论的上传缓存按「账号 + 任务」隔离：离开任务页后仍在后台传，回来能看到进度 / 失败。
  const uploadCacheKey = `comment:${draftScope ?? 'anon'}:${taskId}`
  const draftData = useStore(draftStore, (s) => s.drafts[taskId])
  const input = draftData?.text ?? ''
  const attachments = draftData?.attachments ?? []
  const agentChanges = draftData?.agentChanges ?? []
  const setDraft = useStore(draftStore, (s) => s.setDraft)
  const setDraftAgentChanges = useStore(draftStore, (s) => s.setDraftAgentChanges)
  const clearDraft = useStore(draftStore, (s) => s.clearDraft)
  const markLargeFileSending = useLargeFileUploadStore((s) => s.markSending)
  const flushLargeFiles = useLargeFileUploadStore((s) => s.flushCompleted)

  // 系统分享交接：进入任务后追加文字；大文件直接以流式源入队（不再整段读成 File），
  // 小文件读成 File 交给编辑器现有附件上传。
  // 依赖 incomingShare 对象本身：分享到「当前正在看的任务」时路由不变、组件不重挂，也要触发。
  useEffect(() => {
    if (!incomingShare || incomingShare.taskId !== taskId) return
    if (consumedShareIdRef.current === incomingShare.id) return
    consumedShareIdRef.current = incomingShare.id
    const run = async () => {
      if (incomingShare.text) editorRef.current?.appendText(incomingShare.text)
      const small: Array<{ file: File; item: SharedItem }> = []
      const large: UploadSource[] = []
      for (const item of incomingShare.items) {
        const size = normalizeSharedSize(item.sizeBytes)
        if (size === null) {
          toast.error('无法确定「' + item.name + '」的大小，请改用任务电脑上的文件')
          continue
        }
        if (size > ATTACHMENT_UPLOAD_MAX_BYTES) {
          large.push(contentUriSource({ uri: item.uri, name: item.name, size }))
          continue
        }
        try {
          small.push({ file: await readSharedItem(item), item })
        } catch {
          toast.error('无法读取「' + item.name + '」，请重新分享')
        }
      }
      if (large.length > 0) {
        useLargeFileUploadStore.getState().enqueueSources(taskId, large, draftStore)
      }
      if (small.length > 0) {
        const editor = editorRef.current
        if (editor) {
          await editor.attachSharedFiles(small.map((entry) => entry.file))
        } else {
          // 编辑器已卸载：把小文件放回交接区，下次进入再消费。
          handOffTaskShare({
            id: incomingShare.id + '-retry-' + Date.now(),
            taskId,
            text: '',
            items: small.map((entry) => entry.item),
          })
        }
      }
      onIncomingShareConsumed?.()
    }
    void run()
  }, [incomingShare, taskId, onIncomingShareConsumed, draftStore])

  // 大文件上传不参与 isUploading：发送、审批照常。但要告诉上传队列「当前正在发送」，
  // 完成的引用等这次发送结束（clearDraft 之后）再插入草稿。
  useEffect(() => {
    markLargeFileSending(taskId, sending)
    if (!sending) flushLargeFiles(taskId)
  }, [flushLargeFiles, markLargeFileSending, sending, taskId])

  // 离开任务页不再有发送屏障：已经完成的引用直接写持久化草稿，不丢。
  useEffect(
    () => () => {
      markLargeFileSending(taskId, false)
      flushLargeFiles(taskId)
    },
    [flushLargeFiles, markLargeFileSending, taskId],
  )

  const computers = useComputerStore((s) => s.computers)
  const users = useUserStore((s) => s.users)
  const getUser = useUserStore((s) => s.getUser)

  // 可 @ 智能体 = 本任务已有 ∪ {owner 账号有效且 Computer 未删的：代码库的 ∪ 我自己拥有的}。
  const candidateAgents = useMemo(() => {
    if (!task) return agents
    const memberIds = new Set([...task.agentIds, ...task.pausedAgentIds])
    const teamAgentIds = new Set(task.teamAgentIds ?? [])
    const liveComputerIds = new Set(computers.map((computer) => computer.id))
    const ownedIds = new Set(
      agents
        .filter((agent) =>
          computers.some(
            (computer) =>
              computer.id === agent.computerId && computer.ownerUserId === currentUserId,
          ),
        )
        .map((agent) => agent.id),
    )
    return agents.filter(
      (agent) =>
        memberIds.has(agent.id) ||
        (isEligibleAgent(agent, liveComputerIds) &&
          (teamAgentIds.has(agent.id) || ownedIds.has(agent.id))),
    )
  }, [agents, task, computers, currentUserId])
  const humanCandidates = useMemo(
    () => users.filter((user) => isTeamVisibleHuman(user, task?.teamMemberIds)),
    [users, task?.teamMemberIds],
  )
  // 正文 @ 用编辑器的 mention 节点（AST），不从 Markdown 正则猜：代码块里的链接不算 @。
  const [mentionedAgentIds, setMentionedAgentIds] = useState<number[]>([])

  // Refs for latest values (used in callbacks that depend on both text and attachments)
  const textRef = useRef(input)
  const attachmentsRef = useRef(attachments)
  textRef.current = input
  attachmentsRef.current = attachments

  // 打开任务 / 文案变化（含草稿恢复）时，从编辑器 AST 同步一次已 @ 的智能体。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖正文变化，重新读编辑器当前节点
  useEffect(() => {
    const next = editorRef.current?.getMentionedAgentIds?.() ?? []
    setMentionedAgentIds((prev) => (sameAgentIds(prev, next) ? prev : next))
  }, [taskId, input])

  const handleInputChange = useCallback(
    (value: string) => {
      setDraft(taskId, value, attachmentsRef.current)
      const mentioned = editorRef.current?.getMentionedAgentIds?.() ?? []
      setMentionedAgentIds((prev) => (sameAgentIds(prev, mentioned) ? prev : mentioned))
      if (!task) return
      const current = draftStore.getState().drafts[taskId]?.agentChanges ?? []
      const next = pruneOrphanRoleChanges(current, mentioned, [
        ...task.agentIds,
        ...task.pausedAgentIds,
      ])
      if (next.length !== current.length) setDraftAgentChanges(taskId, next)
    },
    [taskId, task, draftStore, setDraft, setDraftAgentChanges],
  )

  const handleAttachmentsChange = useCallback(
    (newAttachments: TaskDraftAttachment[]) => {
      setDraft(taskId, textRef.current, newAttachments)
    },
    [taskId, setDraft],
  )

  /**
   * 暂存/取消一条成员/职责操作（同一角色或同一成员动作只保留最新一条）。
   * 操作不直接生效，随下一次评论原子发送。
   */
  const handleToggleAgentChange = useCallback(
    (change: TaskAgentChange) => {
      const current = draftStore.getState().drafts[taskId]?.agentChanges ?? []
      const next = current.some((item) => agentChangesEqual(item, change))
        ? current.filter((item) => !agentChangesEqual(item, change))
        : [...current.filter((item) => !agentChangeConflictsWith(item, change)), change]
      setDraftAgentChanges(taskId, next)
    },
    [taskId, draftStore, setDraftAgentChanges],
  )

  const handleToggleMentionedRole = useCallback(
    (agentId: number, role: 'executor' | 'reviewer') => {
      const current = draftStore.getState().drafts[taskId]?.agentChanges ?? []
      setDraftAgentChanges(taskId, toggleMentionedAgentRole(current, agentId, role))
    },
    [taskId, draftStore, setDraftAgentChanges],
  )

  // 单一「能否发送」判定：发送按钮、发送动作与 Ctrl/⌘+Enter 共用同一份内容判断。
  // 流程动作的正文对负责人可选，选中动作本身就可以发送（附件等要求由 server 校验）。
  const canSend = Boolean(
    input.trim() ||
      attachments.length > 0 ||
      agentChanges.length > 0 ||
      selectedWorkflowAction !== null,
  )

  const handleSend = useCallback(async () => {
    const text = input.trim()
    if (!canSend) return
    // 标注层打开时一律不许发：按钮那边是灰的，但 Ctrl/⌘+Enter 走同一个函数，
    // 只靠 disabled 会绕过——评论带着没标注的原图或 pending 图发出去。
    if (annotation) {
      toast.error('先完成或关闭标注，再发送')
      return
    }
    if (sending || isUploadingRef.current || isSendingTemporaryCredentials) return

    const originalAttachments = attachments
    const staged = attachments.filter(
      (attachment) => attachment.status === 'staged-temporary-credential',
    )
    const createdCredentials: Array<{ credentialId: number; name: string }> = []
    if (staged.length > 0) {
      if (!getClient()) {
        toast.error('服务未就绪，请稍后重试')
        return
      }
      setIsSendingTemporaryCredentials(true)
      try {
        for (const attachment of staged) {
          const result =
            'text' in attachment
              ? await useCredentialStore.getState().createTemporaryCredential({
                  taskId,
                  name: PASTE_CREDENTIAL_NAME,
                  content: attachment.text,
                  contentEncoding: 'utf8',
                })
              : await (async () => {
                  const bytes = new Uint8Array(await attachment.file.arrayBuffer())
                  return useCredentialStore.getState().createTemporaryCredential({
                    taskId,
                    name: attachment.name,
                    content: bytesToBase64(bytes),
                    contentEncoding: 'base64',
                  })
                })()
          createdCredentials.push({ credentialId: result.credentialId, name: result.name })
        }
      } catch (error) {
        await Promise.allSettled(
          createdCredentials.map((item) =>
            useCredentialStore.getState().deleteCredential(item.credentialId),
          ),
        )
        if (createdCredentials.length > 0) void useTaskStore.getState().loadTask(taskId)
        setIsSendingTemporaryCredentials(false)
        const code = (error as { code?: string }).code
        toast.error(
          code === 'ObjectInUse' ? '任务已关闭，无法上传临时凭证' : '临时凭证创建失败，请重试',
        )
        return
      }
    }

    // 附件已经在正文里了（内联节点序列化出来的 Markdown），这里只补临时凭证
    const credentialMd = getCredentialMarkdown(createdCredentials)
    const content = [text, credentialMd].filter(Boolean).join('\n\n')

    const mergedChanges = mergeMentionedAgentChanges(
      editorRef.current?.getMentionedAgentIds?.() ?? [],
      agentChanges,
    )
    const sent =
      mergedChanges.length > 0
        ? await onSend(content, selectedWorkflowAction ?? undefined, mergedChanges)
        : selectedWorkflowAction
          ? await onSend(content, selectedWorkflowAction)
          : await onSend(content)
    if (sent) {
      clearDraft(taskId)
      clearUploadCache(uploadCacheKey)
      setSelectedWorkflowAction(null)
    } else if (createdCredentials.length > 0) {
      await Promise.allSettled(
        createdCredentials.map((item) =>
          useCredentialStore.getState().deleteCredential(item.credentialId),
        ),
      )
      setDraft(taskId, input, originalAttachments)
    }
    // 临时凭证会改任务的 credentialIds；刷新任务行让「任务凭证」卡反映最新集合，
    // 同时刷新凭证列表（taskCount / 可见性变化）。
    if (createdCredentials.length > 0) {
      void useTaskStore.getState().loadTask(taskId)
      void useCredentialStore.getState().refreshCredentials()
    }
    setIsSendingTemporaryCredentials(false)
  }, [
    taskId,
    input,
    attachments,
    agentChanges,
    sending,
    canSend,
    selectedWorkflowAction,
    onSend,
    clearDraft,
    uploadCacheKey,
    isSendingTemporaryCredentials,
    setDraft,
    annotation,
  ])

  const restoreEditorFocus = useCallback(() => editorRef.current?.focus(), [])
  const rememberSheetFocus = useCallback(() => {
    // 记下打开流程面板时输入框有没有焦点：有焦点说明键盘本来就开着，关面板才该回焦；
    // 没焦点说明用户是收着键盘点的按钮，这时再回焦等于替他弹出键盘。
    editorHadFocusRef.current = document.activeElement?.closest('.ProseMirror') != null
  }, [])
  // 流程面板：桌面端关闭后始终回焦（Ctrl/⌘+Enter 可直接发送）；
  // 触摸设备按「打开时有没有焦点」决定。
  const restoreEditorFocusAfterSheet = useCallback(() => {
    if (isTouchPrimary() && !editorHadFocusRef.current) return
    restoreEditorFocus()
  }, [restoreEditorFocus])
  // @ 成员面板：只给桌面端回焦。手机端保持现有行为（选完引用不抢焦点、不弹软键盘）。
  const restoreEditorFocusOnDesktop = useCallback(() => {
    if (isTouchPrimary()) return
    restoreEditorFocus()
  }, [restoreEditorFocus])
  const closeAgentSheet = useCallback(() => setMentionPickerOpen(false), [])
  const handleMentionPick = useCallback(
    (agentId: number) => {
      editorRef.current?.insertMention(
        agentId,
        agents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
      )
    },
    [agents],
  )
  const handleMentionUserPick = useCallback(
    (userId: number) => {
      editorRef.current?.insertUserMention(userId, getUser(userId)?.displayName ?? '用户')
    },
    [getUser],
  )
  const openMentionPicker = useCallback(() => {
    setMentionPickerOpen(true)
    // 代码库的智能体只在 repo/get 详情里；打开选择器时按需拉取。
    if (task && task.repoId !== null)
      void useRepoStore
        .getState()
        .fetchRepo(task.repoId)
        .catch(() => undefined)
  }, [task])
  const handleTriggeredMention = useCallback(() => {
    if (isClosed) return
    openMentionPicker()
    // 先打开面板，再删掉触发用的 @：取消选择后输入框里不会留下孤立的 @。
    editorRef.current?.consumeMentionTrigger()
  }, [isClosed, openMentionPicker])

  const handleSubmitShortcut = useCallback(() => {
    void handleSend()
  }, [handleSend])

  const getAgentName = useCallback(
    (agentId: number) => agents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
    [agents],
  )
  // 占位文案保持简单直接，不随流程动作变化。
  const placeholder = '输入评论...'
  // 负责人动作（批准 / 验收 / 退回 / 结束 / 特权）：本人是负责人；任务没有负责人时，创建人操作
  // 会在服务端先成为负责人，所以也算可用。其余成员只能看、不能点。
  const canUseOwnerActions =
    task !== undefined &&
    (task.ownerUserId != null
      ? task.ownerUserId === currentUserId
      : task.createdByUserId != null && task.createdByUserId === currentUserId)
  // 自动跟进只在运行中、未关闭、未完成时展示；没有负责人权限的成员只能关、不能开。
  const autoFollowUp =
    task !== undefined && !isClosed && task.workflowStage !== 'done' && isTaskRunning(task)
      ? {
          enabled: autoFollowUpEnabled,
          pending: autoFollowUpPending,
          canEnable: canUseOwnerActions,
        }
      : undefined

  // 失去负责人动作权限（负责人转交、任务被他人接管）时清掉已选动作，避免挂着发不出去的指令。
  useEffect(() => {
    if (!canUseOwnerActions) setSelectedWorkflowAction(null)
  }, [canUseOwnerActions])

  return (
    <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}>
      {/* Floating card */}
      <div
        ref={cardRef}
        className="relative mx-0 mb-0 bg-white rounded-t-2xl"
        style={{
          boxShadow: '0 -2px 12px rgba(0,0,0,0.06)',
        }}
      >
        {annotation ? (
          <div className="flex h-[52px] items-center justify-between gap-3 px-4">
            {annotationStrokes === 0 ? (
              <span className="min-w-0 flex-1 truncate text-[14px] text-[#8A9199]">
                {isTouchPrimary()
                  ? '单指圈画标注，双指缩放移动'
                  : '滚轮缩放 · 按住空格拖动平移 · 拖动标注'}
              </span>
            ) : (
              <button
                type="button"
                // 不抢焦点：否则点撤销会按浏览器默认失焦、把键盘收起来
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setAnnotationStrokes(annotationRef.current?.undo() ?? 0)}
                disabled={annotationSaving}
                className="flex min-h-8 shrink-0 items-center gap-1.5 text-[15px] text-[#333] disabled:opacity-40"
              >
                <Undo2 size={18} />
                撤销
              </button>
            )}
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void handleAnnotationDone()}
              disabled={annotationSaving}
              className="shrink-0 rounded-full bg-[#1976d2] px-4 py-2 text-[15px] font-medium text-white disabled:opacity-60"
            >
              {annotationSaving ? '保存中…' : '完成'}
            </button>
          </div>
        ) : (
          <TaskInputQuickActions
            isRecurring={isRecurring}
            sessionsLoaded={sessionsLoaded}
            hasSessions={hasSessions}
            isClosed={isClosed}
            noDefaultAgents={
              task?.isRecurring === true &&
              task.agentIds.length === 0 &&
              task.recurringAgentIds.length === 0
            }
            triggering={triggering}
            sending={sending}
            closing={closing}
            reopening={reopening}
            selectedWorkflowAction={selectedWorkflowAction}
            currentStage={currentWorkflowStage}
            onTrigger={onTrigger}
            onOpenAgents={openMentionPicker}
            onOpenWorkflow={() => {
              rememberSheetFocus()
              setWorkflowSheetOpen(true)
            }}
            onCloseTask={onCloseTask}
            onReopenTask={onReopenTask}
          />
        )}

        {/* Separator */}
        <div className="mx-4 h-px bg-[#F0F0F0]" />

        {/* Row 2-3: Shared TaskMessageEditor + Send button via children */}
        <div className="px-4 pt-2">
          <TaskMessageEditor
            ref={editorRef}
            taskId={taskId}
            allowTemporaryCredentials={!isClosed}
            text={input}
            onTextChange={handleInputChange}
            placeholder={placeholder}
            attachments={attachments}
            onAttachmentsChange={handleAttachmentsChange}
            disabled={sending || isSendingTemporaryCredentials}
            allowedCategories={['agent', 'credential', 'repo', 'user']}
            repoId={repoId}
            teamId={task?.teamId}
            onTriggerMention={handleTriggeredMention}
            onUploadingChange={handleUploadingChange}
            onSubmitShortcut={handleSubmitShortcut}
            inlineAttachments
            onScreenshot={() => void handleScreenshot()}
            annotating={annotation !== null || screenshotBusy}
            onInlineImageAnnotate={openInlineAnnotation}
            onInlineImageRemoved={handleInlineImageRemoved}
            onAttachmentPreview={onAttachmentPreview}
            persistUploads
            uploadCacheKey={uploadCacheKey}
            onUploaded={(attachment) => {
              // 编辑器还在：节点已经插进正文；卸载后才需要把引用补进持久化草稿。
              if (mountedRef.current || attachment.status !== 'ready') return
              const current = draftStore.getState().drafts[taskId]
              const snippet =
                attachment.type === 'image'
                  ? `

![${attachment.name}](${attachment.contentRef})`
                  : ` [${attachment.name}](${attachment.contentRef})`
              draftStore
                .getState()
                .setDraft(taskId, (current?.text ?? '') + snippet, current?.attachments ?? [])
            }}
            draftStore={draftStore}
            belowAttachments={
              agentChanges.length > 0 ? (
                <div className="flex items-center gap-2 pt-2 overflow-x-auto">
                  {agentChanges.map((change) => {
                    const { icon: Icon, label } = describeAgentChange(change, getAgentName)
                    return (
                      <div
                        key={`${change.action}-${'role' in change ? change.role : change.agentId}-${'toAgentId' in change ? change.toAgentId : change.agentId}`}
                        className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#F5F5F5] pl-2.5 pr-1 py-1 text-[13px] font-medium text-[#333]"
                      >
                        <Icon size={13} className="text-[#666]" />
                        <span className="whitespace-nowrap">{label}</span>
                        <button
                          type="button"
                          aria-label={`移除待发送操作：${label}`}
                          disabled={sending}
                          onClick={() => handleToggleAgentChange(change)}
                          className="w-5 h-5 rounded-full bg-[#E5E5E5] text-[#666] flex items-center justify-center disabled:opacity-50"
                        >
                          <X size={10} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              ) : undefined
            }
          >
            <Button
              variant={canSend && annotation === null ? 'primary' : 'secondary'}
              size={isDesktop ? 'lg' : 'icon'}
              className={
                isDesktop ? 'shrink-0 gap-1.5 rounded-full px-5' : 'shrink-0 rounded-full h-10 w-10'
              }
              onClick={handleSend}
              disabled={
                !canSend ||
                sending ||
                isUploading ||
                isSendingTemporaryCredentials ||
                // 标注层打开时一律不能发：0 笔也一样，先完成或关闭
                annotation !== null
              }
              title="发送（Ctrl/⌘Enter）"
              aria-label="发送（Ctrl/⌘Enter）"
            >
              {sending || isSendingTemporaryCredentials ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Send size={16} />
              )}
              {isDesktop && '发送'}
            </Button>
          </TaskMessageEditor>
        </div>
      </div>

      {task && (
        <TaskAgentSheet
          open={mentionPickerOpen}
          task={task}
          agents={candidateAgents}
          humans={humanCandidates}
          currentUserId={currentUserId}
          ownerUserId={task.ownerUserId ?? null}
          createdByUserId={task.createdByUserId ?? null}
          onMentionUser={handleMentionUserPick}
          pendingChanges={agentChanges}
          mentionedAgentIds={mentionedAgentIds}
          onClose={closeAgentSheet}
          onAfterClose={restoreEditorFocusOnDesktop}
          onMention={handleMentionPick}
          onToggleChange={handleToggleAgentChange}
          onToggleMentionedRole={handleToggleMentionedRole}
        />
      )}

      <WorkflowSheet
        open={workflowSheetOpen}
        currentStage={currentWorkflowStage}
        privilegedMode={privilegedMode}
        canUseOwnerActions={canUseOwnerActions}
        selectedAction={selectedWorkflowAction}
        onClose={() => setWorkflowSheetOpen(false)}
        onSelect={(action) => {
          setSelectedWorkflowAction(action)
        }}
        onAfterClose={restoreEditorFocusAfterSheet}
        autoFollowUp={autoFollowUp}
        onToggleAutoFollowUp={onToggleAutoFollowUp}
      />

      {annotation && (
        <div
          className="fixed top-0 z-40"
          style={{ left: cardRect.left, width: cardRect.width, height: cardRect.top }}
        >
          <ImageAnnotation
            ref={annotationRef}
            src={annotation.src}
            title={annotation.name || '图片'}
            onClose={cancelAnnotation}
            onStrokeCountChange={setAnnotationStrokes}
          />
        </div>
      )}
    </div>
  )
})

TaskInputBar.displayName = 'TaskInputBar'
