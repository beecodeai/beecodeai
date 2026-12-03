import { AtSign, CircleCheck, GitBranch, Loader2, Play, RotateCcw } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { errorText } from '@/lib/sdk'
import {
  type AnyWorkflowStage,
  type WorkflowAction,
  workflowActionLabel,
} from '@/lib/task-workflow'
import { cn } from '@/lib/utils'

interface TaskInputQuickActionsProps {
  isRecurring: boolean
  sessionsLoaded: boolean
  hasSessions: boolean
  isClosed: boolean
  /** 重复任务默认智能体为空（已暂停）：不再给「执行」，去详情重新选默认智能体 */
  noDefaultAgents?: boolean
  triggering: boolean
  sending: boolean
  closing: boolean
  reopening: boolean
  selectedWorkflowAction: WorkflowAction | null
  /** 当前阶段：决定 confirm 的双文案（批准实施 / 验收通过）。 */
  currentStage: AnyWorkflowStage
  onTrigger?: () => void
  onOpenAgents: () => void
  onOpenWorkflow: () => void
  onCloseTask: () => void | Promise<void>
  onReopenTask: () => void
}

export function TaskInputQuickActions({
  isRecurring,
  sessionsLoaded,
  hasSessions,
  isClosed,
  noDefaultAgents = false,
  triggering,
  sending,
  closing,
  reopening,
  selectedWorkflowAction,
  currentStage,
  onTrigger,
  onOpenAgents,
  onOpenWorkflow,
  onCloseTask,
  onReopenTask,
}: TaskInputQuickActionsProps) {
  const [closeSheetOpen, setCloseSheetOpen] = useState(false)
  const [closeSubmitting, setCloseSubmitting] = useState(false)
  const [closeError, setCloseError] = useState<string | null>(null)
  const closeTriggerRef = useRef<HTMLButtonElement>(null)
  const closeSubmittingRef = useRef(false)

  const restoreCloseTriggerFocus = useCallback(() => {
    requestAnimationFrame(() => closeTriggerRef.current?.focus())
  }, [])

  const closeSheet = useCallback(() => {
    setCloseSheetOpen(false)
    restoreCloseTriggerFocus()
  }, [restoreCloseTriggerFocus])

  const openCloseSheet = useCallback(() => {
    setCloseError(null)
    setCloseSheetOpen(true)
  }, [])

  const handleCloseSheetOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        openCloseSheet()
        return
      }
      if (closeSubmittingRef.current) return
      closeSheet()
    },
    [closeSheet, openCloseSheet],
  )

  const submitClose = useCallback(async () => {
    if (closeSubmittingRef.current) return
    closeSubmittingRef.current = true
    setCloseSubmitting(true)
    setCloseError(null)
    try {
      await onCloseTask()
      closeSubmittingRef.current = false
      setCloseSubmitting(false)
      closeSheet()
    } catch (error) {
      closeSubmittingRef.current = false
      setCloseSubmitting(false)
      setCloseError(errorText(error))
    }
  }, [closeSheet, onCloseTask])

  const closeDescription = isRecurring
    ? '关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录，同时生成下一个重复任务。'
    : '关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录。'

  return (
    <>
      <div className="flex items-center gap-2 px-4 pt-3 pb-2 overflow-x-auto">
        {isRecurring && sessionsLoaded && !hasSessions && !isClosed && !noDefaultAgents && (
          <button
            type="button"
            onClick={onTrigger}
            disabled={triggering}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
          >
            {triggering ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            {triggering ? '触发中…' : '执行'}
          </button>
        )}

        <button
          type="button"
          aria-label="@ 成员"
          onClick={onOpenAgents}
          disabled={sending || isClosed}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
        >
          <AtSign size={13} />
          成员
        </button>

        <button
          type="button"
          onClick={onOpenWorkflow}
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[14px] font-medium transition-all active:scale-95',
            selectedWorkflowAction
              ? 'bg-primary text-primary-foreground'
              : 'bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED]',
          )}
        >
          <GitBranch size={13} />
          {selectedWorkflowAction
            ? workflowActionLabel(selectedWorkflowAction, currentStage)
            : '流程'}
        </button>

        {isClosed ? (
          <button
            type="button"
            onClick={onReopenTask}
            disabled={reopening}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
          >
            {reopening ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
            重新打开
          </button>
        ) : (
          (!isRecurring || !sessionsLoaded || hasSessions) && (
            <button
              ref={closeTriggerRef}
              type="button"
              onClick={openCloseSheet}
              disabled={closing}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#F5F5F5] px-3 py-1.5 text-[14px] font-medium text-[#333] transition-all hover:bg-[#EDEDED] active:scale-95 disabled:opacity-50"
            >
              <CircleCheck size={13} />
              关闭任务
            </button>
          )
        )}
      </div>

      <Modal
        open={closeSheetOpen}
        onOpenChange={handleCloseSheetOpenChange}
        variant="confirm"
        busy={closeSubmitting}
        title="关闭任务"
        description={closeDescription}
        headerExtra={
          closeError ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {closeError}
            </p>
          ) : null
        }
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => void submitClose()}
              disabled={closeSubmitting}
            >
              {closeSubmitting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {closeSubmitting ? '正在关闭…' : '关闭任务'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              onClick={() => setCloseSheetOpen(false)}
              disabled={closeSubmitting}
            >
              取消
            </Button>
          </>
        }
      />
    </>
  )
}
