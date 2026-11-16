import { AtSign, CircleCheck, GitBranch, Loader2, Play, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { errorText } from '@/lib/sdk'
import {
  type AnyWorkflowStage,
  type WorkflowAction,
  workflowActionLabel,
} from '@/lib/task-workflow'
import { cn } from '@/lib/utils'
import { isCapacitor } from '@/utils/platform'

interface TaskInputQuickActionsProps {
  isRecurring: boolean
  sessionsLoaded: boolean
  hasSessions: boolean
  isClosed: boolean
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
  const closeSheetRef = useRef<HTMLDivElement>(null)
  const closeSheetOpenRef = useRef(false)
  const closeSubmittingRef = useRef(false)
  const hasNativeHistoryRef = useRef(false)

  const restoreCloseTriggerFocus = useCallback(() => {
    requestAnimationFrame(() => closeTriggerRef.current?.focus())
  }, [])

  const closeSheet = useCallback(
    (removeNativeHistory: boolean) => {
      closeSheetOpenRef.current = false
      setCloseSheetOpen(false)
      if (removeNativeHistory && isCapacitor() && hasNativeHistoryRef.current) {
        hasNativeHistoryRef.current = false
        window.history.back()
      }
      restoreCloseTriggerFocus()
    },
    [restoreCloseTriggerFocus],
  )

  const openCloseSheet = useCallback(() => {
    setCloseError(null)
    closeSheetOpenRef.current = true
    setCloseSheetOpen(true)
    if (isCapacitor() && !hasNativeHistoryRef.current) {
      window.history.pushState({ taskCloseSheet: true }, '')
      hasNativeHistoryRef.current = true
    }
  }, [])

  const handleCloseSheetOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        openCloseSheet()
        return
      }
      if (closeSubmittingRef.current) return
      closeSheet(true)
    },
    [closeSheet, openCloseSheet],
  )

  useEffect(() => {
    if (!isCapacitor()) return
    const handlePopState = () => {
      if (!closeSheetOpenRef.current || !hasNativeHistoryRef.current) return
      if (closeSubmittingRef.current) {
        window.history.pushState({ taskCloseSheet: true }, '')
        return
      }
      hasNativeHistoryRef.current = false
      closeSheet(false)
    }
    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
      if (!hasNativeHistoryRef.current) return
      hasNativeHistoryRef.current = false
      window.history.back()
    }
  }, [closeSheet])

  const submitClose = useCallback(async () => {
    if (closeSubmittingRef.current) return
    closeSubmittingRef.current = true
    setCloseSubmitting(true)
    setCloseError(null)
    try {
      await onCloseTask()
      closeSubmittingRef.current = false
      setCloseSubmitting(false)
      closeSheet(true)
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
        {isRecurring && sessionsLoaded && !hasSessions && !isClosed && (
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

      <Drawer
        open={closeSheetOpen}
        onOpenChange={handleCloseSheetOpenChange}
        dismissible={!closeSubmitting}
      >
        <DrawerContent
          ref={closeSheetRef}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            closeSheetRef.current?.focus()
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (closeSubmittingRef.current) event.preventDefault()
          }}
          onPointerDownOutside={(event) => {
            if (closeSubmittingRef.current) event.preventDefault()
          }}
        >
          <DrawerHeader>
            <DrawerTitle>关闭任务</DrawerTitle>
            <DrawerDescription className="mt-3 leading-6">{closeDescription}</DrawerDescription>
            {closeError && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {closeError}
              </p>
            )}
          </DrawerHeader>
          <DrawerFooter className="pt-4">
            <Button
              variant="ghost"
              size="lg"
              className="w-full bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive"
              onClick={() => void submitClose()}
              disabled={closeSubmitting}
            >
              {closeSubmitting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {closeSubmitting ? '正在关闭…' : '关闭任务'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </>
  )
}
