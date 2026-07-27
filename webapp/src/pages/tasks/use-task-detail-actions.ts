/**
 * useTaskDetailActions — 任务详情页的回调 handlers
 *
 * 从 detail.tsx 中提取，减少页面文件行数。
 */
import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'

export function useTaskDetailActions(taskId: string | undefined) {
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
    setStage,
    triggerTask,
  } = useTaskStore()
  const { fetchSessions } = useSessionStore()
  const [triggering, setTriggering] = useState(false)
  const [closing, setClosing] = useState(false)
  const [reopening, setReopening] = useState(false)

  const handleSend = useCallback(
    async (content: string, stage?: string) => {
      if (!content || !taskId) return false
      const result = await addComment({
        task_id: taskId,
        content,
        author_type: 'human',
        ...(stage ? { stage } : {}),
      })
      if (!result.ok) toast.error(result.error)
      return result.ok
    },
    [taskId, addComment],
  )

  const handleRetry = useCallback(
    async (comment: { content: string; optimisticKey?: string }) => {
      if (!taskId || !comment.optimisticKey) return
      removeOptimisticComment(comment.optimisticKey)
      const result = await addComment({
        task_id: taskId,
        content: comment.content,
        author_type: 'human',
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

  const handleStageChange = useCallback(
    async (stageId: string | null) => {
      if (!taskId) return
      try {
        await setStage(taskId, stageId)
      } catch (e) {
        console.error('[TaskDetail] handleStageChange failed:', e)
        toast.error(e instanceof Error ? e.message : '切换阶段失败')
      }
    },
    [taskId, setStage],
  )

  const handlePauseAgent = useCallback(
    async (agentId: string) => {
      if (!taskId) return
      try {
        await updateAgents(taskId, undefined, [agentId])
        await fetchSessions(taskId)
        toast.success(`已待命: ${agentId}`)
      } catch (e) {
        console.error('[TaskDetail] handlePauseAgent failed:', e)
        toast.error(e instanceof Error ? e.message : '待命 Agent 失败')
      }
    },
    [taskId, updateAgents, fetchSessions],
  )

  const handleAssignTaskRole = useCallback(
    async (agentId: string, role: 'executor' | 'reviewer') => {
      if (!taskId) return
      try {
        await assignTaskRole(taskId, role, agentId)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '设置职责失败')
      }
    },
    [taskId, assignTaskRole],
  )

  const handlePauseTaskAgent = useCallback(
    async (agentId: string) => {
      if (!taskId) return
      try {
        await pauseTaskAgent(taskId, agentId)
        await fetchSessions(taskId)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '待命 Agent 失败')
      }
    },
    [taskId, pauseTaskAgent, fetchSessions],
  )

  const handleResumeTaskAgent = useCallback(
    async (agentId: string) => {
      if (!taskId) return
      try {
        await resumeTaskAgent(taskId, agentId)
        await fetchSessions(taskId)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '恢复 Agent 失败')
      }
    },
    [taskId, resumeTaskAgent, fetchSessions],
  )

  const handleResumeAgent = useCallback(
    async (agentId: string) => {
      if (!taskId) return
      try {
        await updateAgents(taskId, [agentId])
        await fetchSessions(taskId)
        toast.success(`已恢复: ${agentId}`)
      } catch (e) {
        console.error('[TaskDetail] handleResumeAgent failed:', e)
        toast.error(e instanceof Error ? e.message : '恢复 Agent 失败')
      }
    },
    [taskId, updateAgents, fetchSessions],
  )

  const handleMoveToPending = useCallback(
    async (allAgentIds: string[], allPausedAgentIds: string[]) => {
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
    (sessionId: string) => {
      navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
    },
    [taskId, navigate],
  )

  const handleMentionClick = useCallback(
    (mention: MentionInfo) => {
      if (mention.type === 'agent') {
        navigate(`/agents/${mention.id}`)
      } else if (mention.type === 'task') {
        if (mention.id === taskId) {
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

  return {
    handleSend,
    handleRetry,
    handleClose,
    handleReopen,
    handleStageChange,
    handleMoveToPending,
    handlePauseAgent,
    handleAssignTaskRole,
    handlePauseTaskAgent,
    handleResumeTaskAgent,
    handleResumeAgent,
    handleAgentClick,
    handleMentionClick,
    handleTrigger,
    triggering,
    closing,
    reopening,
  }
}
