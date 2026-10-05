/**
 * useTaskDetailActions — 任务详情页的回调 handlers
 *
 * 从 detail.tsx 中提取，减少页面文件行数。
 */
import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
import { useUserCardStore } from '@/components/user-card/user-card-store'
import { errorText } from '@/lib/sdk'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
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
  const [autoFollowUpPending, setAutoFollowUpPending] = useState(false)

  const handleSend = useCallback(
    async (content: string, workflowAction?: WorkflowAction, agentChanges?: TaskAgentChange[]) => {
      if ((!content && !workflowAction && !agentChanges) || !taskId) return false
      const result = await addComment({
        taskId: taskId,
        content,
        ...(workflowAction ? { workflowAction: workflowAction } : {}),
        ...(agentChanges && agentChanges.length > 0 ? { agentChanges } : {}),
      })
      if (!result.ok) {
        toast.error(result.error)
        // 成员指令未生效（事务回滚），刷新本地任务状态避免草稿指令基于过期状态
        if (agentChanges && agentChanges.length > 0) void loadTask(taskId)
        return false
      }
      if (agentChanges && agentChanges.length > 0) {
        // 成员变化通常由 task.updated 全局事件驱动刷新；这里主动兜底一次，
        // 同时刷新 Session 列表（停用/恢复会结束或重建 Session）
        void loadTask(taskId)
        void fetchSessions(taskId)
      }
      return true
    },
    [taskId, addComment, loadTask, fetchSessions],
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

  const handleMoveToPending = useCallback(
    async (allAgentIds: number[], allPausedAgentIds: number[]) => {
      if (!taskId) return
      const allIds = [...allAgentIds, ...allPausedAgentIds]
      if (allIds.length === 0) {
        toast.info('没有需要移除的智能体')
        return
      }
      const result = await addComment({
        taskId,
        content: '',
        agentChanges: allIds.map((agentId) => ({ action: 'remove_agent' as const, agentId })),
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      await fetchSessions(taskId)
    },
    [taskId, addComment, fetchSessions],
  )

  const handleAgentClick = useCallback(
    (sessionId: number) => {
      navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
    },
    [taskId, navigate],
  )

  const handleMentionClick = useCallback(
    (mention: MentionInfo) => {
      if (mention.type === 'user') {
        const userId = Number(mention.id)
        if (Number.isSafeInteger(userId) && userId > 0) useUserCardStore.getState().open(userId)
      } else if (mention.type === 'agent') {
        navigate(`/agents/${mention.id}`)
      } else if (mention.type === 'task') {
        if (Number(mention.id) === taskId) {
          return
        }
        navigate(`/home/tasks/${mention.id}`)
      } else if (mention.type === 'taskevent') {
        if (mention.taskId === taskId) {
          return
        }
        navigate(`/home/tasks/${mention.taskId}`)
      } else if (mention.type === 'credential') {
        navigate(`/credentials/${mention.id}/detail`)
      } else if (mention.type === 'repo') {
        navigate(`/repos/${mention.id}`)
      } else if (mention.type === 'memory') {
        navigate(`/memories/${mention.id}`)
      }
    },
    [taskId, navigate],
  )

  const handleTrigger = useCallback(async () => {
    if (!taskId) return
    try {
      setTriggering(true)
      await triggerTask(taskId)
    } catch (e) {
      toast.error(getTriggerErrorMessage(e))
    } finally {
      setTriggering(false)
    }
  }, [taskId, triggerTask])

  const handleAutoFollowUpChange = useCallback(
    async (enabled: boolean) => {
      if (!taskId || autoFollowUpPending) return
      setAutoFollowUpPending(true)
      try {
        await updateAutoFollowUp(taskId, enabled)
      } catch (e) {
        toast.error(errorText(e))
      } finally {
        setAutoFollowUpPending(false)
      }
    },
    [taskId, autoFollowUpPending, updateAutoFollowUp],
  )

  const handlePinnedChange = useCallback(
    async (pinned: boolean) => {
      if (!taskId || pinning) return
      setPinning(true)
      try {
        await setPinned(taskId, pinned)
      } catch (e) {
        toast.error(errorText(e))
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
    handleAgentClick,
    handleMentionClick,
    handleTrigger,
    handleAutoFollowUpChange,
    autoFollowUpPending,
    handlePinnedChange,
    triggering,
    closing,
    reopening,
    pinning,
  }
}
