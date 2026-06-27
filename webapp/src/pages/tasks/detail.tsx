/**
 * TaskDetail — 任务详情页
 *
 * 标题区域 + Agent 按钮行 + Comments 列表 + 底部操作区域
 * 默认滚动到页面底部，进入页面时 markAsRead
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import type { VirtuosoHandle } from 'react-virtuoso'
import { Virtuoso } from 'react-virtuoso'
import { toast } from 'sonner'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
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
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'

/** 从评论内容中提取 mentioned agent IDs */
function extractMentionedAgentIds(content: string): string[] {
  const mentionRegex = /\[@([^\]]+)\]\(mention:\/\/agent\/([^)]+)\)/g
  const agentIds: string[] = []
  let match: RegExpExecArray | null = mentionRegex.exec(content)
  while (match !== null) {
    const agentId = decodeURIComponent(match[2])
    if (!agentIds.includes(agentId)) {
      agentIds.push(agentId)
    }
    match = mentionRegex.exec(content)
  }
  return agentIds
}

export function TaskDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()

  const {
    tasks,
    eventLogs,
    sending,
    loadTask,
    closeTask,
    reopenTask,
    updateAgents,
    setStage,
    triggerTask,
    markAsRead,
    addComment,
    removeOptimisticComment,
  } = useTaskStore()
  const { fetchSessions, sessions: sessionsMap } = useSessionStore()
  const { agents, fetchAgents } = useAgentStore()
  const { stages, fetchStages } = useStageStore()

  const [detailSheetOpen, setDetailSheetOpen] = useState(false)
  const [stageSelectorOpen, setStageSelectorOpen] = useState(false)
  const [triggering, setTriggering] = useState(false)

  // Virtuoso 实例引用，用于首次数据加载后滚到底部
  const virtuosoRef = useRef<VirtuosoHandle>(null)

  const task = tasks[id ?? '']

  // 初始加载
  useEffect(() => {
    if (!id) return
    loadTask(id)
    fetchAgents()
    fetchStages()
    fetchSessions(id)
    // 标记已读
    markAsRead(id)
  }, [id, loadTask, fetchAgents, fetchStages, fetchSessions, markAsRead])

  // 用户在详情页期间，新事件到达时自动标记已读
  useEffect(() => {
    if (id && task?.lastEventId) {
      markAsRead(id)
    }
  }, [task?.lastEventId, id, markAsRead])

  // 获取所有事件（用于渲染事件流）
  const allEvents = useMemo(() => {
    return eventLogs[id ?? ''] ?? []
  }, [eventLogs, id])

  // 过滤掉 task_created 事件（信息已在 header 展示），只保留需要渲染的事件
  const displayEvents = useMemo(() => {
    return allEvents.filter((event) => event.type !== 'task_created')
  }, [allEvents])

  // 逐条预估 item 高度，让 Virtuoso 初始总滚动高度更准，减少"测量修正跳动"
  const heightEstimates = useMemo(() => estimateEventHeights(displayEvents), [displayEvents])

  // 数据首次加载完成后滚到底部（最新评论）
  // 用 boolean 依赖（而非 length 数值），确保只在"空→有"触发一次，
  // 后续新事件到达由 followOutput 处理（用户在底部才跟随，读历史不打扰）
  const hasData = displayEvents.length > 0
  useEffect(() => {
    if (hasData && virtuosoRef.current) {
      virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end' })
    }
  }, [hasData])

  /** 发送评论（乐观更新：立即显示，后台发送） */
  const handleSend = useCallback(
    async (content: string) => {
      if (!content || !id) return
      const mentionedAgentIds = extractMentionedAgentIds(content)
      const result = await addComment({
        task_id: id,
        content,
        author_type: 'human',
        mentioned_agent_ids: mentionedAgentIds.length > 0 ? mentionedAgentIds : undefined,
      })
      if (!result.ok) {
        toast.error(result.error)
      }
    },
    [id, addComment],
  )

  /** 重试失败的评论 */
  const handleRetry = useCallback(
    async (comment: { content: string; optimisticKey?: string }) => {
      if (!id || !comment.optimisticKey) return
      // 移除失败的乐观事件，重新发送
      removeOptimisticComment(comment.optimisticKey)
      const mentionedAgentIds = extractMentionedAgentIds(comment.content)
      const result = await addComment({
        task_id: id,
        content: comment.content,
        author_type: 'human',
        mentioned_agent_ids: mentionedAgentIds.length > 0 ? mentionedAgentIds : undefined,
      })
      if (!result.ok) {
        toast.error(result.error)
      }
    },
    [id, addComment, removeOptimisticComment],
  )

  const handleClose = useCallback(async () => {
    if (!id) return
    try {
      await closeTask(id)
    } catch (e) {
      console.error('[TaskDetail] closeTask failed:', e)
    }
  }, [id, closeTask])

  const handlePermanentClose = useCallback(async () => {
    if (!id) return
    try {
      await closeTask(id, true)
    } catch (e) {
      console.error('[TaskDetail] permanent close failed:', e)
    }
  }, [id, closeTask])

  const handleReopen = useCallback(async () => {
    if (!id) return
    try {
      await reopenTask(id)
    } catch (e) {
      console.error('[TaskDetail] reopenTask failed:', e)
    }
  }, [id, reopenTask])

  const handleStageChange = useCallback(
    async (stageId: string | null) => {
      if (!id) return
      try {
        await setStage(id, stageId)
      } catch (e) {
        console.error('[TaskDetail] handleStageChange failed:', e)
        toast.error(e instanceof Error ? e.message : '切换阶段失败')
      }
    },
    [id, setStage],
  )

  /** 待命单个 Agent（暂停，保留上下文） */
  const handlePauseAgent = useCallback(
    async (agentId: string) => {
      if (!id) return
      try {
        await updateAgents(id, [], [agentId])
        await fetchSessions(id)
        toast.success(`已待命: ${agentId}`)
      } catch (e) {
        console.error('[TaskDetail] handlePauseAgent failed:', e)
        toast.error(e instanceof Error ? e.message : '待命 Agent 失败')
      }
    },
    [id, updateAgents, fetchSessions],
  )

  /** 恢复单个待命 Agent */
  const handleResumeAgent = useCallback(
    async (agentId: string) => {
      if (!id) return
      try {
        await updateAgents(id, [agentId], [])
        await fetchSessions(id)
        toast.success(`已恢复: ${agentId}`)
      } catch (e) {
        console.error('[TaskDetail] handleResumeAgent failed:', e)
        toast.error(e instanceof Error ? e.message : '恢复 Agent 失败')
      }
    },
    [id, updateAgents, fetchSessions],
  )

  const handleAgentClick = useCallback(
    (sessionId: string) => {
      navigate(`/home/tasks/${id}/sessions/${sessionId}`)
    },
    [id, navigate],
  )

  const handleMentionClick = useCallback(
    (mention: MentionInfo) => {
      if (mention.type === 'agent') {
        navigate(`/agents/${mention.id}`)
      } else if (mention.type === 'task') {
        if (mention.id === id) {
          toast.info('你已在当前任务页面')
          return
        }
        navigate(`/home/tasks/${mention.id}`)
      }
    },
    [id, navigate],
  )

  const getAgentName = useCallback((agentId: string) => agentId, [])

  const handleSetDetailSheetOpen = useCallback((open: boolean) => {
    setDetailSheetOpen(open)
  }, [])

  /** 重复任务触发 */
  const handleTrigger = useCallback(async () => {
    if (!id) return
    try {
      setTriggering(true)
      await triggerTask(id)
      toast.success('已触发')
    } catch (e) {
      toast.error(getTriggerErrorMessage(e))
    } finally {
      setTriggering(false)
    }
  }, [id, triggerTask])

  // 判断是否有 Session（执行中）
  const hasSessions = useMemo(() => {
    const sessions = sessionsMap[id ?? ''] ?? []
    return sessions.length > 0
  }, [sessionsMap, id])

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
        {/* 标题区域（两行标题，水平居中） */}
        <TaskDetailHeader task={task} onClick={() => handleSetDetailSheetOpen(true)} />

        {/* Agent 按钮行（可横向滚动） */}
        <AgentButtonRow taskId={id ?? ''} onAgentClick={handleAgentClick} />

        {/* Comments 列表 — 虚拟滚动，只渲染可视区域 */}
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

        {/* 底部操作区域 */}
        <TaskInputBar
          taskId={id!}
          onSend={handleSend}
          onCloseTask={handleClose}
          onPermanentCloseTask={handlePermanentClose}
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

        {/* 任务详情 Bottom Sheet */}
        <TaskDetailSheet
          task={task}
          eventLogs={allEvents}
          open={detailSheetOpen}
          onClose={() => handleSetDetailSheetOpen(false)}
          onPauseAgent={handlePauseAgent}
          onResumeAgent={handleResumeAgent}
        />

        {/* 阶段选择 Sheet */}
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
