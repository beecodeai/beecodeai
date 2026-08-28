import { ShieldAlert, TimerReset } from 'lucide-react'
import { WorkflowStageIcon } from '@/components/tasks/workflow-stage-icon.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { WORKFLOW_STAGE_LABELS } from '@/lib/task-workflow.js'

interface TaskCardWorkflowStatusProps {
  task: Pick<TaskConfig, 'workflowStage' | 'privilegedMode' | 'autoFollowUpEnabled'>
  timeDisplay: string
}

export function TaskCardWorkflowStatus({ task, timeDisplay }: TaskCardWorkflowStatusProps) {
  const stageLabel = WORKFLOW_STAGE_LABELS[task.workflowStage]

  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[12px] leading-none">
      <span className="shrink-0 tabular-nums text-slate-500">{timeDisplay}</span>
      {task.privilegedMode && (
        <span
          className="inline-flex text-amber-600"
          role="img"
          aria-label="特权模式已开启"
          title="特权模式已开启"
        >
          <ShieldAlert size={13} strokeWidth={2.25} aria-hidden="true" />
        </span>
      )}
      {task.autoFollowUpEnabled && (
        <span
          className="inline-flex text-blue-600"
          role="img"
          aria-label="自动跟进已开启"
          title="自动跟进已开启"
        >
          <TimerReset size={14} strokeWidth={2.25} aria-hidden="true" />
        </span>
      )}
      <span className="inline-flex items-center gap-1 font-medium text-slate-500">
        <WorkflowStageIcon stage={task.workflowStage} size={14} strokeWidth={2.25} />
        {stageLabel}
      </span>
    </span>
  )
}
