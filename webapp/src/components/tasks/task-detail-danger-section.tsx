/**
 * TaskDetailDangerSection — 危险区：移至待办与永久关闭。
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { DangerRow, Separator } from '@/components/tasks/task-detail-rows.js'
import { Button, FormCard } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'

interface TaskDetailDangerSectionProps {
  task: TaskConfig
  isClosed: boolean
  isRunning: boolean
  onPermanentCloseChange?: (active: boolean) => void
}

export function TaskDetailDangerSection({
  task,
  isClosed,
  isRunning,
  onPermanentCloseChange,
}: TaskDetailDangerSectionProps) {
  const [moveConfirmOpen, setMoveConfirmOpen] = useState(false)
  const [permanentCloseConfirmOpen, setPermanentCloseConfirmOpen] = useState(false)

  const [pendingMoving, setPendingMoving] = useState(false)
  const [pendingClose, setPendingClose] = useState(false)

  const closeTask = useTaskStore((state) => state.closeTask)
  const addComment = useTaskStore((state) => state.addComment)
  const fetchSessions = useSessionStore((state) => state.fetchSessions)

  const showMoveToPending = isRunning
  const showDanger = !isClosed && (showMoveToPending || task.isRecurring)

  const handleMoveToPending = async () => {
    const allIds = [...task.agentIds, ...task.pausedAgentIds]
    if (allIds.length === 0) {
      toast.info('没有需要移除的智能体')
      return
    }
    setPendingMoving(true)
    try {
      const result = await addComment({
        taskId: task.id,
        content: '',
        agentChanges: allIds.map((agentId) => ({ action: 'remove_agent' as const, agentId })),
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      await fetchSessions(task.id)
      setMoveConfirmOpen(false)
    } finally {
      setPendingMoving(false)
    }
  }

  const handlePermanentClose = async () => {
    setPendingClose(true)
    onPermanentCloseChange?.(true)
    try {
      await closeTask(task.id, true)
      setPermanentCloseConfirmOpen(false)
      toast.success('已永久关闭')
    } catch (error) {
      onPermanentCloseChange?.(false)
      toast.error(errorText(error))
    } finally {
      setPendingClose(false)
    }
  }

  return (
    <>
      {showDanger && (
        <div className="mt-5">
          <div className="px-4 pb-2 text-[13px] font-semibold text-[#667085]">危险区</div>
          <FormCard>
            {showMoveToPending && (
              <DangerRow label="移至待办" onClick={() => setMoveConfirmOpen(true)} />
            )}
            {showMoveToPending && task.isRecurring && <Separator />}
            {task.isRecurring && (
              <DangerRow
                label={pendingClose ? '关闭中…' : '永久关闭'}
                onClick={() => setPermanentCloseConfirmOpen(true)}
                disabled={pendingClose}
              />
            )}
          </FormCard>
        </div>
      )}

      <Modal
        open={permanentCloseConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !pendingClose) setPermanentCloseConfirmOpen(false)
        }}
        variant="confirm"
        busy={pendingClose}
        title="永久关闭"
        description="关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录，不再生成下一个重复任务。"
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              disabled={pendingClose}
              onClick={() => void handlePermanentClose()}
            >
              {pendingClose ? '关闭中…' : '永久关闭'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={pendingClose}
              onClick={() => setPermanentCloseConfirmOpen(false)}
            >
              取消
            </Button>
          </>
        }
      />

      <Modal
        open={moveConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !pendingMoving) setMoveConfirmOpen(false)
        }}
        variant="confirm"
        busy={pendingMoving}
        title="移至待办"
        description="将移除全部智能体，任务回到待办；已产生的会话保留。"
        footer={
          <>
            <Button
              variant="primary"
              size="lg"
              disabled={pendingMoving}
              onClick={() => void handleMoveToPending()}
            >
              {pendingMoving ? '处理中…' : '确认移至待办'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={pendingMoving}
              onClick={() => setMoveConfirmOpen(false)}
            >
              取消
            </Button>
          </>
        }
      />
    </>
  )
}
