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
import { PageLayout } from '@/components/page-layout'
import { AgentButtonRow } from '@/components/tasks/agent-button-row'
import { CommentCard } from '@/components/tasks/comment-card'
import { StageSelectorSheet } from '@/components/tasks/stage-selector-sheet'
import { SystemEventCard } from '@/components/tasks/system-event-card'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header'
import { TaskDetailSheet } from '@/components/tasks/task-detail-sheet'
import { TaskInputBar } from '@/components/tasks/task-input-bar'
import { Button } from '@/components/ui'
import { PerformanceProfiler } from '@/lib/performance-profiler'
import { useAgentStore } from '@/services/agent-store'
import { useSessionStore } from '@/services/session-store'
import { useStageStore } from '@/services/stage-store'
import { useTaskStore } from '@/services/task-store'
import { estimateEventHeights } from '@/utils/comment-height-estimate'
import { useTaskDetailActions } from './use-task-detail-actions'

export function TaskDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()

  const { tasks, eventLogs, sending, loadTask, markAsRead } = useTaskStore()
  const { fetchSessions, sessions: sessionsMap } = useSessionStore()
  const { agents, fetchAgents } = useAgentStore()
  const { stages, fetchStages } = useStageStore()

  const [detailSheetOpen, setDetailSheetOpen] = useState(false)
  const [stageSelectorOpen, setStageSelectorOpen] = useState(false)
  const [expandedComments, setExpandedComments] = useState<Set<number>>(new Set())
  const virtuosoRef = useRef<VirtuosoHandle>(null)

  const task = tasks[id ?? '']

  // 回调 handlers 提取到 hook
  const {
    handleSend,
    handleRetry,
    handleClose,
    handleReopen,
    handleStageChange,
    handlePauseAgent,
    handleResumeAgent,
    handleAgentClick,
    handleMentionClick,
    handleTrigger,
    triggering,
  } = useTaskDetailActions(id)

  // 初始加载
  useEffect(() => {
    if (!id) return
    loadTask(id)
    fetchAgents()
    fetchStages()
    fetchSessions(id)
    markAsRead(id)
  }, [id, loadTask, fetchAgents, fetchStages, fetchSessions, markAsRead])

  // 用户在详情页期间，新事件到达时自动标记已读
  useEffect(() => {
    if (id && task?.lastEventId) markAsRead(id)
  }, [task?.lastEventId, id, markAsRead])

  // 事件数据
  const allEvents = useMemo(() => eventLogs[id ?? ''] ?? [], [eventLogs, id])
  const displayEvents = useMemo(
    () => allEvents.filter((e) => e.type !== 'task_created' || (e as { content?: string }).content),
    [allEvents],
  )
  const heightEstimates = useMemo(() => estimateEventHeights(displayEvents), [displayEvents])

  // 数据首次加载完成后滚到底部
  const hasData = displayEvents.length > 0
  useEffect(() => {
    if (hasData && virtuosoRef.current) {
      virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end' })
    }
  }, [hasData])

  const hasSessions = useMemo(() => (sessionsMap[id ?? ''] ?? []).length > 0, [sessionsMap, id])
  const getAgentName = useCallback((agentId: string) => agentId, [])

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
        <TaskDetailHeader task={task} onClick={() => setDetailSheetOpen(true)} />
        <AgentButtonRow taskId={id ?? ''} onAgentClick={handleAgentClick} />

        <Virtuoso
          ref={virtuosoRef}
          className="flex-1 bg-muted/30"
          data={displayEvents}
          heightEstimates={heightEstimates}
          defaultItemHeight={120}
          increaseViewportBy={{ top: 800, bottom: 800 }}
          minOverscanItemCount={4}
          skipAnimationFrameInResizeObserver
          followOutput="smooth"
          computeItemKey={(_index, event) =>
            event.type === 'comment' ? (event.optimisticKey ?? event.id) : event.id
          }
          itemContent={(_index, event) => {
            if (event.type === 'comment') {
              return (
                <div className="px-3 py-2 comment-card-container">
                  <CommentCard
                    comment={event}
                    agentDisplayName={event.author_id ?? undefined}
                    onMentionClick={handleMentionClick}
                    onRetry={handleRetry}
                    expanded={expandedComments.has(event.id)}
                    onToggleExpand={() => handleToggleCommentExpand(event.id)}
                  />
                </div>
              )
            }
            return (
              <div className="px-3 py-2">
                <SystemEventCard event={event} getAgentName={getAgentName} />
              </div>
            )
          }}
        />

        <TaskInputBar
          taskId={id!}
          onSend={handleSend}
          onCloseTask={handleClose}
          onReopenTask={handleReopen}
          onTrigger={handleTrigger}
          onStageClick={() => setStageSelectorOpen(true)}
          sending={sending}
          isClosed={isClosed}
          isRecurring={task?.isRecurring ?? false}
          hasSessions={hasSessions}
          triggering={triggering}
          agents={agents}
        />

        <TaskDetailSheet
          task={task}
          eventLogs={allEvents}
          open={detailSheetOpen}
          onClose={() => setDetailSheetOpen(false)}
          onPauseAgent={handlePauseAgent}
          onResumeAgent={handleResumeAgent}
        />

        <StageSelectorSheet
          open={stageSelectorOpen}
          stages={stages}
          currentStage={task?.stage ?? null}
          onClose={() => setStageSelectorOpen(false)}
          onConfirm={handleStageChange}
        />
      </PageLayout>
    </PerformanceProfiler>
  )
}
