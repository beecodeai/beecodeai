/**
 * TaskDetail — 任务详情页
 *
 * 标题区域 + Agent 按钮行 + Comments 列表 + 底部操作区域
 * 默认滚动到页面底部，进入页面时 markAsRead
 *
 * 回调逻辑已提取到 useTaskDetailActions hook。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import type { VirtuosoHandle } from 'react-virtuoso'
import { Virtuoso } from 'react-virtuoso'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { usePreviewHistory } from '@/components/attachment-preview/use-preview-history'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer.js'
import { PageLayout } from '@/components/page-layout'
import { AgentButtonRow } from '@/components/tasks/agent-button-row'
import { CommentCard } from '@/components/tasks/comment-card'
import { PullRequestDetailSheet } from '@/components/tasks/pull-request-detail-sheet'
import { SystemEventCard } from '@/components/tasks/system-event-card'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header'
import { TaskDetailSheet } from '@/components/tasks/task-detail-sheet'
import { TaskInputBar } from '@/components/tasks/task-input-bar'
import { Button } from '@/components/ui'
import { PerformanceProfiler } from '@/lib/performance-profiler'
import type { PullRequestLink, TaskEvent } from '@/lib/schemas/task-events'
import type { WorkflowAction } from '@/lib/task-workflow.js'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'
import { estimateEventHeights } from '@/utils/comment-height-estimate'
import { parseTaskIdParam } from '@/utils/task-id'
import { formatDateTime } from '@/utils/time-format'
import { useTaskDetailActions } from './use-task-detail-actions'

/** 合成展示项：任务描述气泡（不在事件流中，仅 UI 层构造） */
interface TaskDescriptionItem {
  type: 'task_description'
  id: string
  description: string
  createdAt: number
}

type DisplayItem = TaskEvent | TaskDescriptionItem

export function TaskDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parseTaskIdParam(idParam)
  const navigate = useNavigate()

  const {
    tasks,
    eventLogs,
    pullRequestStates,
    sending,
    loadTask,
    markAsRead,
    recordPullRequestState,
  } = useTaskStore()
  const { fetchSessions, sessions: sessionsMap } = useSessionStore()
  const { agents, fetchAgents } = useAgentStore()
  const repos = useRepoStore((state) => state.repos)

  const [detailSheetOpen, setDetailSheetOpen] = useState(false)
  const [pullRequestLink, setPullRequestLink] = useState<PullRequestLink | null>(null)
  const [expandedComments, setExpandedComments] = useState<Set<number>>(new Set())
  const [preview, setPreview] = useState<{
    taskId: number
    target: AttachmentPreviewTarget
  } | null>(null)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  // 仅当用户自己发送评论时，才在乐观事件插入后滚动到底部一次。
  // 用于替代 followOutput：避免展开最后一条评论 / Agent 回复 / 图片加载触发自动贴底。
  const scrollAfterLocalSendRef = useRef(false)
  const prevDisplayLenRef = useRef(0)
  // 同一任务访问中不因后续事件重复抢占用户阅读位置。
  const hasInitiallyScrolledRef = useRef(false)
  const currentScrollVisitTaskIdRef = useRef(id)

  const task = tasks[id ?? '']
  const repoName = task ? repos.find((repo) => repo.id === task.repoId)?.name : null
  const activePreview = preview && preview.taskId === id ? preview.target : null
  const closePreview = useCallback(() => setPreview(null), [])
  const handlePreviewRequest = useCallback(
    (target: AttachmentPreviewTarget) => {
      if (!id) return
      setPreview({ taskId: id, target })
    },
    [id],
  )
  const dismissPreview = usePreviewHistory(activePreview !== null, closePreview)

  // 回调 handlers 提取到 hook
  const {
    handleSend,
    handleRetry,
    handleClose,
    handleReopen,
    handleMoveToPending,
    handleAssignTaskRole,
    handlePauseTaskAgent,
    handleResumeTaskAgent,
    handleAgentClick,
    handleMentionClick,
    handleTrigger,
    handleAutoFollowUpChange,
    triggering,
    closing,
    reopening,
  } = useTaskDetailActions(id)

  // 初始加载
  useEffect(() => {
    if (!id) return
    loadTask(id)
    fetchAgents()
    fetchSessions(id)
    markAsRead(id)
  }, [id, loadTask, fetchAgents, fetchSessions, markAsRead])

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
  const displayItems = useMemo<DisplayItem[]>(() => {
    const events = allEvents.filter((e) => e.type !== 'task_created')
    if (task?.description) {
      const descItem: TaskDescriptionItem = {
        type: 'task_description',
        id: `${task.id}__description`,
        description: task.description,
        createdAt: task.createdAt,
      }
      return [descItem, ...events]
    }
    return events
  }, [allEvents, task?.description, task?.id, task?.createdAt])
  const heightEstimates = useMemo(() => {
    return displayItems.map((item) => {
      if (item.type === 'task_description') {
        return estimateEventHeights([
          { type: 'comment', content: item.description, authorType: 'human' },
        ])[0]
      }
      return estimateEventHeights([item])[0]
    })
  }, [displayItems])

  // 当前路由任务的事件加载完成且有展示内容后滚到底部。
  // TaskDetail 在 /tasks/:id 之间跳转时会复用，不能只依赖 hasData：
  // 已缓存任务之间切换时 hasData 会持续为 true，仍需为每次访问重新定位。
  // eventLogs 的 key 存在才表示 loadTask 的事件请求完成；description 已缓存时不能提前定位。
  const hasData = displayItems.length > 0
  useEffect(() => {
    // 每次路由任务变化都是一次独立访问，即使中间任务没有展示项也要重置定位状态。
    if (currentScrollVisitTaskIdRef.current !== id) {
      currentScrollVisitTaskIdRef.current = id
      hasInitiallyScrolledRef.current = false
    }
    if (hasData && eventsLoaded && !hasInitiallyScrolledRef.current && virtuosoRef.current) {
      hasInitiallyScrolledRef.current = true
      virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end' })
    }
  }, [hasData, id, eventsLoaded])

  // 用户自己发送评论：乐观事件插入后只滚动到底一次。
  // 不依赖 followOutput，因此展开评论/新消息到达/图片加载都不会抢滚动位置。
  const handleSendAndScroll = useCallback(
    async (content: string, workflowAction?: WorkflowAction) => {
      scrollAfterLocalSendRef.current = true
      const sent = await handleSend(content, workflowAction)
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

  const hasSessions = useMemo(() => (sessionsMap[id ?? ''] ?? []).length > 0, [sessionsMap, id])
  const executorSessionId = useMemo(() => {
    const matches = (sessionsMap[id ?? ''] ?? []).filter(
      (session) => session.agentId === task?.executorAgentId && session.desiredState === 'active',
    )
    return matches.length === 1 ? matches[0].id : null
  }, [id, sessionsMap, task?.executorAgentId])
  const getAgentName = useCallback(
    (agentId: number) => agents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
    [agents],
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

  // 404 处理
  if (!task) {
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
              onClick={() => setDetailSheetOpen(true)}
            />
            <AgentButtonRow taskId={id ?? 0} onAgentClick={handleAgentClick} />

            <Virtuoso
              ref={virtuosoRef}
              className="flex-1 bg-muted/30"
              data={displayItems}
              heightEstimates={heightEstimates}
              defaultItemHeight={120}
              increaseViewportBy={{ top: 800, bottom: 800 }}
              minOverscanItemCount={4}
              skipAnimationFrameInResizeObserver
              computeItemKey={(_index, item) => {
                if (item.type === 'task_description') return item.id
                if (item.type === 'comment') return item.optimisticKey ?? item.id
                return item.id
              }}
              itemContent={(_index, item) => {
                if (item.type === 'task_description') {
                  return (
                    <div className="px-3 py-2 flex flex-col items-end">
                      <div className="flex items-center gap-2 mb-1 flex-row-reverse">
                        <span className="text-[16px] font-medium text-slate-600">Boss</span>
                        <span className="text-[12px] text-slate-400">
                          {formatDateTime(item.createdAt)}
                        </span>
                      </div>
                      <div className="w-full rounded-2xl bg-primary/10 text-foreground rounded-tr-md px-4 py-2.5 break-words">
                        <MarkdownRenderer
                          content={item.description}
                          className="text-[16px] leading-relaxed"
                          enableImagePreview
                          onMentionClick={handleMentionClick}
                          onPreviewRequest={handlePreviewRequest}
                        />
                      </div>
                    </div>
                  )
                }
                if (item.type === 'comment') {
                  return (
                    <div className="px-3 py-2 comment-card-container">
                      <CommentCard
                        comment={item}
                        agentName={item.authorId === null ? undefined : getAgentName(item.authorId)}
                        onMentionClick={handleMentionClick}
                        onRetry={handleRetry}
                        expanded={expandedComments.has(item.id)}
                        onToggleExpand={() => handleToggleCommentExpand(item.id)}
                        currentTaskId={id}
                        onPullRequestClick={setPullRequestLink}
                        pullRequestStates={pullRequestStates}
                        onPreviewRequest={handlePreviewRequest}
                      />
                    </div>
                  )
                }
                return (
                  <div className="px-3 py-2">
                    <SystemEventCard
                      event={item}
                      getAgentName={getAgentName}
                      currentTaskId={id}
                      onMentionClick={handleMentionClick}
                      onPullRequestClick={setPullRequestLink}
                      pullRequestStates={pullRequestStates}
                      onRetry={handleRetry}
                      onPreviewRequest={handlePreviewRequest}
                    />
                  </div>
                )
              }}
            />
          </div>
          {activePreview && (
            <TaskAttachmentPreview target={activePreview} onClose={dismissPreview} />
          )}
        </div>

        <TaskInputBar
          taskId={id!}
          onSend={handleSendAndScroll}
          onCloseTask={handleClose}
          onReopenTask={handleReopen}
          onTrigger={handleTrigger}
          sending={sending}
          isClosed={isClosed}
          isRecurring={task?.isRecurring ?? false}
          hasSessions={hasSessions}
          triggering={triggering}
          closing={closing}
          reopening={reopening}
          agents={agents}
          currentWorkflowStage={task.workflowStage}
          privilegedMode={task.privilegedMode}
          repoId={task?.repoId}
          task={task}
          onAssignTaskRole={handleAssignTaskRole}
          onPauseTaskAgent={handlePauseTaskAgent}
          onResumeTaskAgent={handleResumeTaskAgent}
        />

        <TaskDetailSheet
          task={task}
          repoName={repoName}
          eventLogs={allEvents}
          open={detailSheetOpen}
          onClose={() => setDetailSheetOpen(false)}
          onMoveToPending={() => handleMoveToPending(task.agentIds, task.pausedAgentIds)}
          onAutoFollowUpChange={handleAutoFollowUpChange}
        />
        <PullRequestDetailSheet
          taskId={id!}
          executorSessionId={executorSessionId}
          executorAgentId={task.executorAgentId}
          executorAgentName={task.executorAgentId ? getAgentName(task.executorAgentId) : undefined}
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
