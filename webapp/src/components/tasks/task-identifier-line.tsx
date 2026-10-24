/**
 * TaskIdentifierLine — 任务标识行（状态 → 代码库#编号 → 复制）
 *
 * 放在任务标题下面：进行中 / 已关闭是标题文本下，待办是标题输入框下。
 * 状态在最左作类别标识；复制紧跟被复制的编号（亲密性）。
 * 只放这三项：流程阶段与特权只在任务对话页头展示。
 */
import { Check, Copy } from 'lucide-react'
import { TaskStatusIcon } from '@/components/tasks/task-status-icon.js'
import { formatTaskReferenceFor } from '@/lib/display-labels'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { isTaskRunning } from '@/lib/task-state.js'
import { cn } from '@/lib/utils'

type TaskStatusShape = Pick<TaskConfig, 'status' | 'agentIds' | 'pausedAgentIds'>

/** 任务生命周期：已关闭 / 进行中（开放且有 Agent）/ 待办（开放且无 Agent）。 */
export function taskLifecycleLabel(task: TaskStatusShape): string {
  if (task.status === 'closed') return '已关闭'
  return isTaskRunning(task) ? '进行中' : '待办'
}

interface TaskIdentifierLineProps {
  task: TaskConfig
  repoName?: string | null
  copied: boolean
  onCopy: () => void
  className?: string
}

export function TaskIdentifierLine({
  task,
  repoName,
  copied,
  onCopy,
  className,
}: TaskIdentifierLineProps) {
  return (
    <div className={cn('flex min-w-0 items-center gap-3', className)}>
      <span className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-[#344054]">
        <TaskStatusIcon status={task.status} />
        {taskLifecycleLabel(task)}
      </span>
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate text-[13px] text-slate-500">
          {task.teamName ? `${task.teamName} · ` : ''}
          {formatTaskReferenceFor(task, repoName)}
        </span>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[12px] font-semibold text-muted-foreground active:opacity-70"
        >
          {copied ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
          {copied ? '已复制' : '复制'}
        </button>
      </span>
    </div>
  )
}
