import { ChevronRight } from 'lucide-react'
import type { FC } from 'react'
import { useNavigate } from 'react-router'
import type { UsageReport, UsageTaskRow } from '@/lib/sdk/modules/usage'
import { cn } from '@/lib/utils'
import { formatPercent, formatTokens } from '../usage-format'

interface TaskUsageProps {
  taskUsage: UsageTaskRow[]
  attribution: UsageReport['attribution']
}

const TaskRow: FC<{ task: UsageTaskRow; onClick: () => void; showDivider: boolean }> = ({
  task,
  onClick,
  showDivider,
}) => (
  <button
    type="button"
    onClick={onClick}
    className={cn(
      'flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/50',
      showDivider && 'border-t border-border',
    )}
  >
    <div className="min-w-0 flex-1">
      <div className="truncate text-sm font-medium text-foreground">{task.taskTitle}</div>
      <div className="mt-0.5 truncate text-xs text-muted-foreground">
        {task.agentName} · {task.sessionCount} 个会话 · 命中 {formatPercent(task.cacheHitRate)}
      </div>
    </div>
    <span className="text-sm tabular-nums text-foreground">{formatTokens(task.totalTokens)}</span>
    <ChevronRight size={17} className="shrink-0 text-muted-foreground/50" />
  </button>
)

export const TaskUsage: FC<TaskUsageProps> = ({ taskUsage, attribution }) => {
  const navigate = useNavigate()

  return (
    <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
      {taskUsage.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-muted-foreground">
          没有匹配到 BeeCodeAI 管理的会话
        </p>
      ) : (
        taskUsage.map((task, index) => (
          <TaskRow
            key={`${task.taskId}:${task.agentId}:${task.runtimeType}`}
            task={task}
            showDivider={index > 0}
            onClick={() => navigate(`/home/tasks/${task.taskId}`)}
          />
        ))
      )}
      <p className="border-t border-border px-4 py-3 text-xs leading-5 text-muted-foreground">
        已归因 {attribution.matchedSessions}/{attribution.totalSessions}{' '}
        个会话。按会话统计，可能与每日总览的去重口径不同。
      </p>
    </div>
  )
}
