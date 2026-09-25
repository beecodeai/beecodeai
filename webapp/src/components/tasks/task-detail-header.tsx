/**
 * TaskDetailHeader — 任务详情页标题区域
 *
 * 两行标题：状态图标+标题 / RepoName#TaskID+阶段 pill
 * 水平居中，与返回箭头垂直居中
 * 点击主副标题区域弹出 TaskDetailSheet
 */
import { ArrowLeft, CornerDownRight, Pin, RotateCw, ShieldAlert, TimerReset } from 'lucide-react'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { TaskStatusIcon } from '@/components/tasks/task-status-icon.js'
import { WorkflowStageIcon } from '@/components/tasks/workflow-stage-icon.js'
import { formatTaskReference } from '@/lib/display-labels'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { WORKFLOW_STAGE_LABELS } from '@/lib/task-workflow.js'
import { cn } from '@/lib/utils'

interface TaskDetailHeaderProps {
  task: TaskConfig
  repoName?: string | null
  onClick?: () => void
  backTarget?: string
  onTogglePinned: () => void
  pinning?: boolean
}

export function TaskDetailHeader({
  task,
  repoName,
  onClick,
  backTarget = '/home',
  onTogglePinned,
  pinning = false,
}: TaskDetailHeaderProps) {
  const navigate = useNavigate()
  const isClosed = task.status === 'closed'
  const workflowLabel = useMemo(
    () => WORKFLOW_STAGE_LABELS[task.workflowStage],
    [task.workflowStage],
  )
  return (
    <div className="w-full shrink-0 border-b border-slate-100 bg-white">
      <div className="px-4 pt-2 pb-1.5">
        <div className="flex items-center">
          {/* 返回按钮 */}
          <button
            type="button"
            aria-label="返回任务列表"
            className="w-12 h-8 flex items-center pl-1 hover:bg-slate-100 active:scale-95 transition-all shrink-0"
            onClick={() => navigate(backTarget)}
          >
            <ArrowLeft size={20} className="text-foreground" />
          </button>

          {/* 标题区域（水平居中，点击弹出 sheet） */}
          <div
            data-task-title-slot="true"
            className="flex h-[42px] min-w-0 flex-1 cursor-pointer flex-col justify-center text-center transition-opacity active:opacity-70"
            onClick={onClick}
          >
            {/* 第一行：状态图标 + 标题 */}
            <div className="flex items-center justify-center gap-1.5">
              <TaskStatusIcon status={task.status} />
              {task.parentTaskId !== null && (
                <CornerDownRight
                  size={15}
                  className="shrink-0 text-primary"
                  role="img"
                  aria-label="子任务"
                />
              )}
              <h1
                className={cn(
                  'text-[17px] font-semibold leading-tight truncate',
                  isClosed ? 'text-slate-500' : 'text-slate-900',
                )}
              >
                {task.title}
              </h1>
              {task.isRecurring && <RotateCw size={14} className="text-slate-400 shrink-0" />}
            </div>

            {/* 第二行：RepoName#TaskID + Workflow Badge + 特权/自动跟进标识 */}
            <div className="flex items-center justify-center gap-1.5 mt-0.5">
              <span className="text-[12px] text-slate-500 shrink-0">
                {formatTaskReference(task.id, repoName)}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                <WorkflowStageIcon stage={task.workflowStage} size={11} strokeWidth={2.4} />
                {workflowLabel}
              </span>
              {task.privilegedMode && (
                <span
                  className="inline-flex shrink-0 text-amber-600"
                  role="img"
                  aria-label="特权模式已开启"
                  title="特权模式已开启"
                >
                  <ShieldAlert size={13} strokeWidth={2.25} aria-hidden="true" />
                </span>
              )}
              {task.autoFollowUpEnabled && (
                <span
                  className="inline-flex shrink-0 text-blue-600"
                  role="img"
                  aria-label="自动跟进已开启"
                  title="自动跟进已开启"
                >
                  <TimerReset size={14} strokeWidth={2.25} aria-hidden="true" />
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            aria-label={task.pinnedAt != null ? '取消置顶' : '置顶任务'}
            disabled={pinning}
            onClick={onTogglePinned}
            className="w-12 h-8 flex items-center justify-end pr-1 hover:bg-slate-100 active:scale-95 transition-all shrink-0 disabled:opacity-50"
          >
            <Pin
              size={19}
              className={task.pinnedAt != null ? 'text-primary fill-current' : 'text-slate-500'}
            />
          </button>
        </div>
      </div>
    </div>
  )
}
