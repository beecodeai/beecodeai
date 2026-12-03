import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import type { VirtuosoHandle } from 'react-virtuoso'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'
import type {
  AttachmentPreviewTarget,
  ImageGalleryItem,
} from '@/components/attachment-preview/types'
import { usePreviewHistory } from '@/components/attachment-preview/use-preview-history'
import { MemorySheet } from '@/components/memory/memory-sheet'
import { PageLayout } from '@/components/page-layout'
import { AgentButtonRow } from '@/components/tasks/agent-button-row'
import { PullRequestDetailSheet } from '@/components/tasks/pull-request-detail-sheet'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header'
import { TaskInputBar, type TaskInputBarHandle } from '@/components/tasks/task-input-bar'
import { Button } from '@/components/ui'
import { PerformanceProfiler } from '@/lib/performance-profiler'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { errorText, isSdkError } from '@/lib/sdk'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import type { WorkflowAction } from '@/lib/task-workflow.js'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import {
  type PendingTaskShare,
  takeTaskShare,
  useShareTargetStore,
} from '@/services/share-target-store'
import { useTaskStore } from '@/services/task-store'
import { parseTaskIdParam } from '@/utils/task-id'
import {
  buildTaskDisplayItems,
  estimateTaskDisplayItems,
  isProcessItem,
  taskDisplayItemKey,
} from './task-display-items'
import { TaskEventList } from './task-event-list'
import { parseTaskFocus, resolveTaskFocusIndex } from './task-focus'
import { buildTaskImageGallery } from './task-image-gallery'
import { useTaskDetailActions } from './use-task-detail-actions'

const EMPTY_SESSION_IDS: number[] = []

interface PreviewEntry {
  id: number
  target: AttachmentPreviewTarget
  /** 该层自带的图片图库（Markdown 附件正文内图片），缺省时用任务级图库。 */
  gallery?: ImageGalleryItem[]
}

export function TaskDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parseTaskIdParam(idParam)
  const navigate = useNavigate()
  const location = useLocation()
  const backTarget =
    (location.state as { returnTo?: unknown } | null)?.returnTo === '/home/search'
      ? '/home/search'
      : '/home'

  const {
    taskById,
    eventLogs,
    sending,
    loadTask,
    markAsRead,
    recordPullRequestState,
    setOpenDetailTaskId,
  } = useTaskStore()
  const fetchSessions = useSessionStore((state) => state.fetchSessions)
  const sessionIds = useSessionStore((state) =>
    id === undefined ? EMPTY_SESSION_IDS : (state.sessionIdsByTask[id] ?? EMPTY_SESSION_IDS),
  )
  const sessionsLoaded = useSessionStore((state) =>
    id === undefined ? false : state.loadedTaskIds[id] === true,
  )
  const { agents, fetchAgents } = useAgentStore()

  const [pullRequestLink, setPullRequestLink] = useState<PullRequestLink | null>(null)
  // 已拉过详情的任务 id：区分「加载中」与「确实不存在」，避免刚导航过来闪出「任务不存在」。
  const [loadedTaskId, setLoadedTaskId] = useState<number | null>(null)
  const [taskLoadError, setTaskLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [expandedComments, setExpandedComments] = useState<Set<number>>(new Set())
  // 手动展开的过程消息（默认两行）。最后一条不参与：它按完整卡片渲染。
  const [expandedProcess, setExpandedProcess] = useState<Set<number>>(new Set())
  const [preview, setPreview] = useState<{
    taskId: number
    entries: PreviewEntry[]
  } | null>(null)
  const nextPreviewIdRef = useRef(1)
  const inputBarRef = useRef<TaskInputBarHandle>(null)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  // 仅当用户自己发送评论时，才在乐观事件插入后滚动到底部一次。
  // 用于替代 followOutput：避免展开最后一条评论 / Agent 回复 / 图片加载触发自动贴底。
  const scrollAfterLocalSendRef = useRef(false)
  const prevDisplayLenRef = useRef(0)
  // 同一任务访问中不因后续事件重复抢占用户阅读位置。
  const hasInitiallyScrolledRef = useRef(false)
  const currentScrollVisitTaskIdRef = useRef(id)
  // 定位锚点：focus 解析后只在 location.key 变化时应用一次（同一条链接重复点击也会重新定位）。
  const appliedFocusKeyRef = useRef<string | null>(null)
  const focusTimerRef = useRef<number | undefined>(undefined)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)

  // 系统分享交接：按 taskId + location.key 每次进入都检查一次，不能只靠挂载——
  // TaskDetail 在 /tasks/:id 之间跳转会复用组件（见下方滚动定位的注释）。
  // 分享到「当前正在看的任务」时路由不变，靠 shareVersion 变化触发。
  const shareVersion = useShareTargetStore((state) => state.version)
  const [incomingShare, setIncomingShare] = useState<PendingTaskShare | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: location.key / shareVersion 只作触发条件，effect 内不需要它们的值
  useEffect(() => {
    if (id === undefined) return
    const share = takeTaskShare(id)
    if (share) setIncomingShare(share)
  }, [id, location.key, shareVersion])
  const clearIncomingShare = useCallback(() => setIncomingShare(null), [])

  const task = taskById[id ?? '']
  const repoName = useRepoStore((state) =>
    task && task.repoId !== null ? state.getRepo(task.repoId)?.name : null,
  )
  const previewEntries = preview && preview.taskId === id ? preview.entries : []
  const activePreview = previewEntries.at(-1)?.target ?? null
  const popPreview = useCallback(() => {
    setPreview((current) => {
      if (!current || current.entries.length <= 1) return null
      return { ...current, entries: current.entries.slice(0, -1) }
    })
  }, [])
  const annotatePreviewImage = useCallback((item: { src: string; name: string }) => {
    inputBarRef.current?.annotatePreviewImage({
      ...item,
      onInserted: () => setPreview(null),
    })
  }, [])
  const handlePreviewRequest = useCallback(
    (target: AttachmentPreviewTarget, context?: { gallery?: ImageGalleryItem[] }) => {
      if (!id) return
      const entry = { id: nextPreviewIdRef.current, target, gallery: context?.gallery }
      nextPreviewIdRef.current += 1
      setPreview((current) =>
        current?.taskId === id
          ? { ...current, entries: [...current.entries, entry] }
          : { taskId: id, entries: [entry] },
      )
    },
    [id],
  )
  const dismissPreview = usePreviewHistory(previewEntries.length, popPreview)

  const {
    handleSend,
    handleRetry,
    handleClose,
    handleReopen,
    handleAgentClick,
    handleMentionClick,
    handleTrigger,
    handleAutoFollowUpChange,
    memorySheetId,
    closeMemorySheet,
    autoFollowUpPending,
    triggering,
    closing,
    reopening,
  } = useTaskDetailActions(id)
  const runtime = useOptionalAppRuntime()

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 只是「重试」的触发键，不参与 effect 逻辑
  useEffect(() => {
    if (!id) return
    let cancelled = false
    setTaskLoadError(null)
    void Promise.resolve(loadTask(id, { throwOnError: true }))
      .then(() => {
        // 同一 id 重复 set 会被 React 忽略，不会触发生成中的 effect 自循环。
        if (!cancelled) setLoadedTaskId(id)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        // 真不存在：按「任务不存在」展示；网络/接入器失败要显示错误与重试，不能混为一谈。
        if (isSdkError(error) && error.code === 'ObjectNotFound') {
          setLoadedTaskId(id)
          return
        }
        setTaskLoadError(errorText(error))
      })
    fetchAgents()
    fetchSessions(id)
    markAsRead(id)
    return () => {
      cancelled = true
    }
  }, [id, loadTask, fetchAgents, fetchSessions, markAsRead, reloadKey])

  // 记录「当前打开的任务详情」；重连后 App 只对它补拉一次 Task Event。
  useEffect(() => {
    if (!id) return
    setOpenDetailTaskId(id)
    return () => setOpenDetailTaskId(null)
  }, [id, setOpenDetailTaskId])

  useEffect(() => {
    setPreview((current) => (current && current.taskId !== id ? null : current))
  }, [id])

  // 用户在详情页期间，新事件到达时自动标记已读
  useEffect(() => {
    if (id && task?.lastEventId) markAsRead(id)
  }, [task?.lastEventId, id, markAsRead])

  // 事件数据
  const eventsForTask = eventLogs[id ?? '']
  const eventsLoaded = id !== undefined && Object.hasOwn(eventLogs, id)
  const allEvents = useMemo(() => eventsForTask ?? [], [eventsForTask])
  const displayItems = useMemo(() => buildTaskDisplayItems(allEvents), [allEvents])
  // search 参数只表达「看哪一条」；解析不到时保持原来的进任务到底部。
  const focusParam = useMemo(
    () => new URLSearchParams(location.search).get('focus'),
    [location.search],
  )
  const focus = useMemo(() => parseTaskFocus(focusParam), [focusParam])
  const focusIndex = useMemo(() => {
    if (!focus || !eventsLoaded) return null
    return resolveTaskFocusIndex(focus, displayItems, allEvents)
  }, [focus, eventsLoaded, displayItems, allEvents])
  const getAgentName = useCallback(
    (agentId: number) => agents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
    [agents],
  )
  const lastItemId = displayItems.at(-1)?.id ?? null
  // 过程项默认两行；只有显式展开时才显示全文。最后一条按卡片高度估算。
  const isProcessRowNow = useCallback(
    (item: (typeof displayItems)[number]) => {
      if (!isProcessItem(item)) return false
      if (item.id === lastItemId) return false
      return !expandedProcess.has(item.id)
    },
    [expandedProcess, lastItemId],
  )
  // 高度预估只在「展示项集合 / focus 定位」变化时重建（即新事件、切任务、跳转定位）。
  // 展开、收起不能重建：虚拟列表会把新数组当成一组新尺寸重新初始化，把滚动位置重置成 0
  // （实测：过程行收起时 scrollTop 2202 → 1286 → 0）。展开收起后由 ResizeObserver 实测修正。
  // 展开状态与 Agent 名单用 ref 读最新值，不进依赖，避免它们变化时顺手重建数组。
  const isProcessRowNowRef = useRef(isProcessRowNow)
  isProcessRowNowRef.current = isProcessRowNow
  const getAgentNameRef = useRef(getAgentName)
  getAgentNameRef.current = getAgentName
  const heightEstimates = useMemo(
    () =>
      estimateTaskDisplayItems(
        displayItems,
        (agentId) => getAgentNameRef.current(agentId),
        (item) => isProcessRowNowRef.current(item),
      ),
    [displayItems, focusIndex],
  )
  const imageGallery = useMemo(() => buildTaskImageGallery(displayItems), [displayItems])
  // 预览层自带的图库（如 Markdown 附件正文内图片）优先于任务级图库。
  const activePreviewGallery = previewEntries.at(-1)?.gallery ?? imageGallery
  const activeGalleryKey = activePreview?.kind === 'image' ? activePreview.galleryKey : undefined
  const activeImageIndex = activeGalleryKey
    ? activePreviewGallery.findIndex((image) => image.galleryKey === activeGalleryKey)
    : -1
  const navigateImagePreview = useCallback(
    (offset: number) => {
      setPreview((current) => {
        const currentEntry = current?.entries.at(-1)
        if (!current || current.taskId !== id || currentEntry?.target.kind !== 'image')
          return current
        const currentGallery = currentEntry.gallery ?? imageGallery
        const currentGalleryKey = currentEntry.target.galleryKey
        const currentIndex = currentGalleryKey
          ? currentGallery.findIndex((image) => image.galleryKey === currentGalleryKey)
          : -1
        const nextImage = currentGallery[currentIndex + offset]
        if (!nextImage) return current
        return {
          ...current,
          entries: [...current.entries.slice(0, -1), { ...currentEntry, target: nextImage }],
        }
      })
    },
    [id, imageGallery],
  )
  const imageNavigation =
    activeImageIndex >= 0 && activePreviewGallery.length > 1
      ? {
          index: activeImageIndex,
          count: activePreviewGallery.length,
          onPrevious: () => navigateImagePreview(-1),
          onNext: () => navigateImagePreview(1),
        }
      : undefined

  // 当前路由任务的事件加载完成且有展示内容后滚到底部。
  // TaskDetail 在 /tasks/:id 之间跳转时会复用，不能只依赖 hasData：
  // 已缓存任务之间切换时 hasData 会持续为 true，仍需为每次访问重新定位。
  // eventLogs 的 key 存在才表示 loadTask 的事件请求完成；description 已缓存时不能提前定位。
  const hasData = displayItems.length > 0
  // 有可解析的锚点时不要先滚到底：否则会先到底部再跳到目标。
  const skipInitialBottomScroll = focus !== null && focusIndex !== null
  useEffect(() => {
    // 每次路由任务变化都是一次独立访问，即使中间任务没有展示项也要重置定位状态。
    if (currentScrollVisitTaskIdRef.current !== id) {
      currentScrollVisitTaskIdRef.current = id
      hasInitiallyScrolledRef.current = false
    }
    if (
      hasData &&
      eventsLoaded &&
      !hasInitiallyScrolledRef.current &&
      !skipInitialBottomScroll &&
      virtuosoRef.current
    ) {
      hasInitiallyScrolledRef.current = true
      virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end' })
    }
  }, [hasData, id, eventsLoaded, skipInitialBottomScroll])

  // 定位：location.key 每次导航都不同（同一 URL 点击也会生成新 key），
  // 因此重复点同一条链接、浏览器前进后退都能重新定位。
  useEffect(() => {
    if (!focus) {
      window.clearTimeout(focusTimerRef.current)
      setFocusedKey(null)
      return
    }
    if (!eventsLoaded) return
    if (appliedFocusKeyRef.current === location.key) return
    appliedFocusKeyRef.current = location.key
    if (focusIndex === null) return
    const item = displayItems[focusIndex]
    if (!item) return
    hasInitiallyScrolledRef.current = true
    // 从附件预览里点事件链接属于同任务内跳转，预览层不会自己关。
    setPreview(null)
    if (isProcessItem(item) && item.id !== lastItemId)
      setExpandedProcess((prev) => new Set(prev).add(item.id))
    virtuosoRef.current?.scrollToIndex({ index: focusIndex, align: 'start', offset: -8 })
    setFocusedKey(taskDisplayItemKey(item))
    window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => setFocusedKey(null), 2400)
  }, [eventsLoaded, focus, focusIndex, displayItems, location.key])

  useEffect(() => () => window.clearTimeout(focusTimerRef.current), [])

  // 用户自己发送评论：乐观事件插入后只滚动到底一次。
  // 不依赖 followOutput，因此展开评论/新消息到达/图片加载都不会抢滚动位置。
  const handleSendAndScroll = useCallback(
    async (content: string, workflowAction?: WorkflowAction, agentChanges?: TaskAgentChange[]) => {
      scrollAfterLocalSendRef.current = true
      const sent = await handleSend(content, workflowAction, agentChanges)
      // 发送结束（无论成功失败）清空标记，避免未插入乐观事件时长列表不变导致后续误滚动。
      // 若乐观事件已使长度增加，下方的滚动 effect 已滚动并清过标记，这里再清一次无害。
      scrollAfterLocalSendRef.current = false
      return sent
    },
    [handleSend],
  )

  useEffect(() => {
    const len = displayItems.length
    if (scrollAfterLocalSendRef.current && len > prevDisplayLenRef.current && virtuosoRef.current) {
      const handle = virtuosoRef.current
      scrollAfterLocalSendRef.current = false
      // 用 requestAnimationFrame 延后一帧：等 Virtuoso 把刚插入的乐观评论布局/测量完，
      // 再计算 'LAST' + align:'end' 的终点，避免高度未测准时滚不到绝对底。
      // 与 react-virtuoso 内部 followOutput 的 rAF 延迟一致。
      requestAnimationFrame(() => {
        handle?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' })
      })
    }
    prevDisplayLenRef.current = len
  }, [displayItems.length])

  // 每次渲染后清空发送标记：标记只在「置 true → 用户发送乐观事件插入 → 滚动 effect 消费」的瞬间为真，
  // 之后必须失效，避免发送瞬间秒切任务等极端竞态下误把其他任务滚到底。
  useEffect(() => {
    scrollAfterLocalSendRef.current = false
  })

  const hasSessions = useMemo(
    () => sessionsLoaded && sessionIds.length > 0,
    [sessionsLoaded, sessionIds.length],
  )

  const handleExpandProcess = useCallback((itemId: number) => {
    setExpandedProcess((prev) => new Set(prev).add(itemId))
  }, [])
  const handleCollapseProcess = useCallback(
    (itemId: number) => {
      const index = displayItems.findIndex((item) => item.id === itemId)
      setExpandedProcess((prev) => {
        const next = new Set(prev)
        next.delete(itemId)
        return next
      })
      setExpandedComments((prev) => {
        const next = new Set(prev)
        next.delete(itemId)
        return next
      })
      if (index < 0) return
      // 收起后这一行缩回两行：把它的顶部钉在视口顶部，视线落在「这条从哪开始」，
      // 而不是让列表在高度骤减后把滚动位置丢掉（实测会归零）。
      // 两次 rAF：等 Virtuoso 量完新高度再定位，避免又被重排覆盖。
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({ index, align: 'start', offset: -8 })
        })
      })
    },
    [displayItems],
  )

  // Agent 评论折叠/展开切换（页面级状态保持）
  const handleToggleCommentExpand = useCallback((commentId: number) => {
    setExpandedComments((prev) => {
      const next = new Set(prev)
      if (next.has(commentId)) {
        next.delete(commentId)
      } else {
        next.add(commentId)
      }
      return next
    })
  }, [])

  if (!task) {
    if (taskLoadError) {
      return (
        <PageLayout>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
            <p className="text-muted-foreground text-sm">任务加载失败</p>
            <p className="text-muted-foreground text-xs">{taskLoadError}</p>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((value) => value + 1)}>
              重试
            </Button>
          </div>
        </PageLayout>
      )
    }
    if (id !== undefined && loadedTaskId !== id) {
      return (
        <PageLayout>
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        </PageLayout>
      )
    }
    return (
      <PageLayout>
        <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">任务不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/home')}>
            返回首页
          </Button>
        </div>
      </PageLayout>
    )
  }

  const isClosed = task?.status === 'closed'

  return (
    <PerformanceProfiler id="TaskDetail">
      <PageLayout className="bg-muted/30">
        <div className="relative isolate flex min-h-0 flex-1 flex-col">
          <div
            className="flex min-h-0 flex-1 flex-col"
            aria-hidden={activePreview ? true : undefined}
            inert={activePreview ? true : undefined}
          >
            <TaskDetailHeader
              task={task}
              repoName={repoName}
              backTarget={backTarget}
              onClick={() => navigate(`/home/tasks/${task.id}/edit`)}
            />
            <AgentButtonRow taskId={id ?? 0} onAgentClick={handleAgentClick} />

            <TaskEventList
              virtuosoRef={virtuosoRef}
              items={displayItems}
              heightEstimates={heightEstimates}
              focusedKey={focusedKey}
              taskId={id!}
              getAgentName={getAgentName}
              onMentionClick={handleMentionClick}
              onRetry={handleRetry}
              expandedComments={expandedComments}
              onToggleCommentExpand={handleToggleCommentExpand}
              expandedProcess={expandedProcess}
              onExpandProcess={handleExpandProcess}
              onCollapseProcess={handleCollapseProcess}
              lastItemId={lastItemId}
              onPullRequestClick={setPullRequestLink}
              onPreviewRequest={handlePreviewRequest}
            />
          </div>
          {previewEntries.map((entry, index) => {
            const active = index === previewEntries.length - 1
            return (
              <TaskAttachmentPreview
                key={entry.id}
                target={entry.target}
                onClose={dismissPreview}
                nested={index > 0}
                active={active}
                layerIndex={index}
                onPreviewRequest={handlePreviewRequest}
                onMentionClick={handleMentionClick}
                onPullRequestClick={setPullRequestLink}
                onAnnotateImage={annotatePreviewImage}
                imageNavigation={active ? imageNavigation : undefined}
              />
            )
          })}
        </div>

        <TaskInputBar
          ref={inputBarRef}
          taskId={id!}
          onSend={handleSendAndScroll}
          onCloseTask={handleClose}
          onReopenTask={handleReopen}
          onTrigger={handleTrigger}
          sending={sending}
          isClosed={isClosed}
          isRecurring={task?.isRecurring ?? false}
          hasSessions={hasSessions}
          sessionsLoaded={sessionsLoaded}
          triggering={triggering}
          closing={closing}
          reopening={reopening}
          agents={agents}
          currentWorkflowStage={task.workflowStage}
          onAttachmentPreview={handlePreviewRequest}
          incomingShare={incomingShare}
          onIncomingShareConsumed={clearIncomingShare}
          privilegedMode={task.privilegedMode}
          repoId={task?.repoId ?? undefined}
          task={task}
          autoFollowUpEnabled={task.autoFollowUpEnabled}
          autoFollowUpPending={autoFollowUpPending}
          onToggleAutoFollowUp={handleAutoFollowUpChange}
          currentUserId={runtime?.user?.id}
        />

        <MemorySheet memoryId={memorySheetId} onClose={closeMemorySheet} />

        <PullRequestDetailSheet
          key={pullRequestLink?.canonicalUrl ?? 'closed'}
          taskId={id!}
          link={pullRequestLink}
          open={pullRequestLink !== null}
          onAgentAction={handleSendAndScroll}
          onSnapshotLoaded={(link, snapshot) =>
            recordPullRequestState(link, snapshot.state, snapshot.lastRefreshedAt)
          }
          onOpenChange={(open) => {
            if (!open) setPullRequestLink(null)
          }}
        />
      </PageLayout>
    </PerformanceProfiler>
  )
}
