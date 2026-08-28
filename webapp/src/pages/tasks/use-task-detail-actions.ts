/**
 * useTaskDetailActions — 任务详情页的回调 handlers
 *
 * 从 detail.tsx 中提取，减少页面文件行数。
 */
import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
import type { WorkflowAction } from '@/lib/task-workflow.js'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'

export function useTaskDetailActions(taskId: number | undefined) {
  const navigate = useNavigate()
  const {
    addComment,
    removeOptimisticComment,
    closeTask,
    reopenTask,
    updateAgents,
    assignTaskRole,
    pauseTaskAgent,
    resumeTaskAgent,
    loadTask,
    triggerTask,
    updateAutoFollowUp,
    setPinned,
  } = useTaskStore()
  const { fetchSessions } = useSessionStore()
  const [triggering, setTriggering] = useState(false)
  const [closing, setClosing] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [pinning, setPinning] = useState(false)

  const handleSend = useCallback(
    async (content: string, workflowAction?: WorkflowAction) => {
      if ((!content && !workflowAction) || !taskId) return false
      const result = await addComment({
        taskId: taskId,
        content,
        ...(workflowAction ? { workflowAction: workflowAction } : {}),
      })
      if (!result.ok) toast.error(result.error)
      return result.ok
    },
    [taskId, addComment],
  )

  const handleRetry = useCallback(
    async (
      comment: { content: string; optimisticKey?: string },
      workflowAction?: WorkflowAction,
    ) => {
      if (!taskId || !comment.optimisticKey) return
      removeOptimisticComment(comment.optimisticKey)
      const result = await addComment({
        taskId: taskId,
        content: comment.content,
        ...(workflowAction ? { workflowAction: workflowAction } : {}),
      })
      if (!result.ok) toast.error(result.error)
    },
    [taskId, addComment, removeOptimisticComment],
  )

  const handleClose = useCallback(async () => {
    if (!taskId || closing) return
    setClosing(true)
    try {
      await closeTask(taskId)
    } catch (e) {
      console.error('[TaskDetail] closeTask failed:', e)
    } finally {
      setClosing(false)
    }
  }, [taskId, closing, closeTask])

  const handleReopen = useCallback(async () => {
    if (!taskId || reopening) return
    setReopening(true)
    try {
      await reopenTask(taskId)
    } catch (e) {
      console.error('[TaskDetail] reopenTask failed:', e)
    } finally {
      setReopening(false)
    }
  }, [taskId, reopening, reopenTask])

  const handleAssignTaskRole = useCallback(
    async (agentId: number, role: 'executor' | 'reviewer') => {
      if (!taskId) return
      try {
        await assignTaskRole(taskId, role, agentId)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '设置职责失败')
        await loadTask(taskId)
      }
    },
    [taskId, assignTaskRole, loadTask],
  )

  const handlePauseTaskAgent = useCallback(
    async (agentId: number) => {
      if (!taskId) return
      try {
        await pauseTaskAgent(taskId, agentId)
        void fetchSessions(taskId)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '停用 Agent 失败')
        await loadTask(taskId)
      }
    },
    [taskId, pauseTaskAgent, fetchSessions, loadTask],
  )

  const handleResumeTaskAgent = useCallback(
    async (agentId: number) => {
      if (!taskId) return
      try {
        await resumeTaskAgent(taskId, agentId)
        void fetchSessions(taskId)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '恢复 Agent 失败')
        await loadTask(taskId)
      }
    },
    [taskId, resumeTaskAgent, fetchSessions, loadTask],
  )

  const handleMoveToPending = useCallback(
    async (allAgentIds: number[], allPausedAgentIds: number[]) => {
      if (!taskId) return
      const allIds = [...allAgentIds, ...allPausedAgentIds]
      if (allIds.length === 0) {
        toast.info('没有需要移除的 Agent')
        return
      }
      try {
        await updateAgents(taskId, undefined, undefined, allIds)
        await fetchSessions(taskId)
        toast.success('已移至待办')
      } catch (e) {
        console.error('[TaskDetail] handleMoveToPending failed:', e)
        toast.error(e instanceof Error ? e.message : '移至待办失败')
      }
    },
    [taskId, updateAgents, fetchSessions],
  )

  const handleAgentClick = useCallback(
    (sessionId: number) => {
      navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
    },
    [taskId, navigate],
  )

  const handleMentionClick = useCallback(
    (mention: MentionInfo) => {
      if (mention.type === 'agent') {
        navigate(`/agents/${mention.id}`)
      } else if (mention.type === 'task') {
        if (Number(mention.id) === taskId) {
          toast.info('你已在当前任务页面')
          return
        }
        navigate(`/home/tasks/${mention.id}`)
      } else if (mention.type === 'credential') {
        navigate(`/credentials/${mention.id}/edit`)
      } else if (mention.type === 'repo') {
        navigate(`/repos/${mention.id}`)
      }
    },
    [taskId, navigate],
  )

  const handleTrigger = useCallback(async () => {
    if (!taskId) return
    try {
      setTriggering(true)
      await triggerTask(taskId)
      toast.success('已触发')
    } catch (e) {
      toast.error(getTriggerErrorMessage(e))
    } finally {
      setTriggering(false)
    }
  }, [taskId, triggerTask])

  const handleAutoFollowUpChange = useCallback(
    async (enabled: boolean) => {
      if (!taskId) return
      try {
        await updateAutoFollowUp(taskId, enabled)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '更新自动跟进失败')
      }
    },
    [taskId, updateAutoFollowUp],
  )

  const handlePinnedChange = useCallback(
    async (pinned: boolean) => {
      if (!taskId || pinning) return
      setPinning(true)
      try {
        await setPinned(taskId, pinned)
        toast.success(pinned ? '已置顶' : '已取消置顶')
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '更新置顶状态失败')
      } finally {
        setPinning(false)
      }
    },
    [taskId, pinning, setPinned],
  )

  return {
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
    handlePinnedChange,
    triggering,
    closing,
    reopening,
    pinning,
  }
}
