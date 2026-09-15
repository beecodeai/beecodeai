import { AtSign, GitBranch, Loader2, Play, RotateCcw, XCircle } from 'lucide-react'
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { WORKFLOW_ACTION_LABELS, type WorkflowAction } from '@/lib/task-workflow'
import { cn } from '@/lib/utils'

export type CloseHoldState = 'idle' | 'holding' | 'submitting'

const CLOSE_HOLD_FEEDBACK_MS = 400
const CLOSE_HOLD_TOTAL_MS = 1200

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
  onTrigger?: () => void
  onOpenAgents: () => void
  onOpenWorkflow: () => void
  onCloseTask: () => void | Promise<void>
  onReopenTask: () => void
  onCloseHoldStateChange?: (state: CloseHoldState) => void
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
  onTrigger,
  onOpenAgents,
  onOpenWorkflow,
  onCloseTask,
  onReopenTask,
  onCloseHoldStateChange,
}: TaskInputQuickActionsProps) {
  const [closeHoldState, setCloseHoldState] = useState<CloseHoldState>('idle')
  const [reopenBlocked, setReopenBlocked] = useState(false)
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reopenReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const holdingRef = useRef(false)
  const feedbackStartedRef = useRef(false)
  const submittingRef = useRef(false)
  const reopenBlockedRef = useRef(false)

  const publishCloseHoldState = useCallback(
    (state: CloseHoldState) => {
      setCloseHoldState(state)
      onCloseHoldStateChange?.(state)
    },
    [onCloseHoldStateChange],
  )

  const clearCloseTimers = useCallback(() => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current)
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
    feedbackTimerRef.current = null
    closeTimerRef.current = null
  }, [])

  const finishCloseHold = useCallback(() => {
    if (!holdingRef.current || submittingRef.current) return
    holdingRef.current = false
    submittingRef.current = true
    reopenBlockedRef.current = true
    setReopenBlocked(true)
    clearCloseTimers()
    publishCloseHoldState('submitting')
    void Promise.resolve()
      .then(onCloseTask)
      .finally(() => {
        submittingRef.current = false
        feedbackStartedRef.current = false
        publishCloseHoldState('idle')
      })
  }, [clearCloseTimers, onCloseTask, publishCloseHoldState])

  const startCloseHold = useCallback(() => {
    if (closing || holdingRef.current || submittingRef.current) return
    holdingRef.current = true
    feedbackStartedRef.current = false
    clearCloseTimers()
    feedbackTimerRef.current = setTimeout(() => {
      if (!holdingRef.current) return
      feedbackStartedRef.current = true
      publishCloseHoldState('holding')
    }, CLOSE_HOLD_FEEDBACK_MS)
    closeTimerRef.current = setTimeout(finishCloseHold, CLOSE_HOLD_TOTAL_MS)
  }, [clearCloseTimers, closing, finishCloseHold, publishCloseHoldState])

  const cancelCloseHold = useCallback(() => {
    if (!holdingRef.current || submittingRef.current) return
    const showInstruction = !feedbackStartedRef.current
    holdingRef.current = false
    feedbackStartedRef.current = false
    clearCloseTimers()
    publishCloseHoldState('idle')
    if (showInstruction) toast.info('长按关闭任务')
  }, [clearCloseTimers, publishCloseHoldState])

  useEffect(() => {
    const unblockReopenAfterRelease = () => {
      if (!reopenBlockedRef.current) return
      if (reopenReleaseTimerRef.current) clearTimeout(reopenReleaseTimerRef.current)
      reopenReleaseTimerRef.current = setTimeout(() => {
        reopenBlockedRef.current = false
        setReopenBlocked(false)
        reopenReleaseTimerRef.current = null
      }, 0)
    }
    const cancelOnWindowBlur = () => {
      cancelCloseHold()
      unblockReopenAfterRelease()
    }
    const cancelWhenHidden = () => {
      if (document.hidden) {
        cancelCloseHold()
        unblockReopenAfterRelease()
      }
    }
    window.addEventListener('blur', cancelOnWindowBlur)
    window.addEventListener('pointerup', unblockReopenAfterRelease)
    window.addEventListener('pointercancel', unblockReopenAfterRelease)
    window.addEventListener('keyup', unblockReopenAfterRelease)
    document.addEventListener('visibilitychange', cancelWhenHidden)
    return () => {
      window.removeEventListener('blur', cancelOnWindowBlur)
      window.removeEventListener('pointerup', unblockReopenAfterRelease)
      window.removeEventListener('pointercancel', unblockReopenAfterRelease)
      window.removeEventListener('keyup', unblockReopenAfterRelease)
      document.removeEventListener('visibilitychange', cancelWhenHidden)
      clearCloseTimers()
      if (reopenReleaseTimerRef.current) clearTimeout(reopenReleaseTimerRef.current)
      if (!submittingRef.current) onCloseHoldStateChange?.('idle')
    }
  }, [cancelCloseHold, clearCloseTimers, onCloseHoldStateChange])

  const handleClosePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    startCloseHold()
  }

  const handleClosePointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    cancelCloseHold()
  }

  const handleCloseKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key !== ' ' && event.key !== 'Enter') || event.repeat) return
    event.preventDefault()
    startCloseHold()
  }

  const handleCloseKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    cancelCloseHold()
  }

  return (
    <div className="flex items-center gap-2 px-4 pt-3 pb-2 overflow-x-auto">
      {isRecurring && sessionsLoaded && !hasSessions && !isClosed && (
        <button
          type="button"
          onClick={onTrigger}
          disabled={triggering}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
        >
          {triggering ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
          {triggering ? '触发中…' : '执行'}
        </button>
      )}

      <button
        type="button"
        onClick={onOpenAgents}
        disabled={sending || isClosed}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
      >
        <AtSign size={13} />
        智能体
      </button>

      <button
        type="button"
        onClick={onOpenWorkflow}
        className={cn(
          'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[14px] font-medium transition-all active:scale-95',
          selectedWorkflowAction
            ? 'bg-primary text-primary-foreground'
            : 'bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED]',
        )}
      >
        <GitBranch size={13} />
        {selectedWorkflowAction ? WORKFLOW_ACTION_LABELS[selectedWorkflowAction] : '流程'}
      </button>

      {isClosed ? (
        <button
          type="button"
          onClick={onReopenTask}
          disabled={reopening || reopenBlocked}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
        >
          {reopening ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
          重新打开
        </button>
      ) : (
        (!isRecurring || !sessionsLoaded || hasSessions) && (
          <button
            type="button"
            aria-label="长按关闭任务"
            onPointerDown={handleClosePointerDown}
            onPointerUp={handleClosePointerUp}
            onPointerCancel={cancelCloseHold}
            onLostPointerCapture={cancelCloseHold}
            onContextMenu={(event) => event.preventDefault()}
            onSelect={(event) => event.preventDefault()}
            onKeyDown={handleCloseKeyDown}
            onKeyUp={handleCloseKeyUp}
            disabled={closing || closeHoldState === 'submitting'}
            className={cn(
              'inline-flex touch-none select-none items-center gap-1.5 rounded-full bg-[#F5F5F5] px-3 py-1.5 text-[14px] font-medium text-[#333] transition-all [-webkit-touch-callout:none] disabled:opacity-50',
              closeHoldState === 'holding' && 'scale-[0.97] text-[#DC3545]',
            )}
          >
            {closing ? <Loader2 size={13} className="animate-spin" /> : <XCircle size={13} />}
            {closeHoldState === 'holding' ? '按住关闭' : '关闭任务'}
          </button>
        )
      )}
    </div>
  )
}
