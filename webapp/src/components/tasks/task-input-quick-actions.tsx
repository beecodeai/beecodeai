import { AtSign, GitBranch, Loader2, Play, XCircle } from 'lucide-react'
import { WORKFLOW_ACTION_LABELS, type WorkflowAction } from '@/lib/task-workflow'
import { cn } from '@/lib/utils'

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
  onCloseTask: () => void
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
  onTrigger,
  onOpenAgents,
  onOpenWorkflow,
  onCloseTask,
  onReopenTask,
}: TaskInputQuickActionsProps) {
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
          disabled={reopening}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
        >
          重新打开
        </button>
      ) : (
        (!isRecurring || !sessionsLoaded || hasSessions) && (
          <button
            type="button"
            onClick={onCloseTask}
            disabled={closing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#DC3545] hover:bg-[#FDE8E8] active:scale-95 transition-all disabled:opacity-50"
          >
            {closing ? <Loader2 size={13} className="animate-spin" /> : <XCircle size={13} />}
            关闭任务
          </button>
        )
      )}
    </div>
  )
}
