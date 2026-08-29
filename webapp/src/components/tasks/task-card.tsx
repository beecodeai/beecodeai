import { TaskAgentSessionBadges } from '@/components/tasks/task-agent-session-badges'
import { TaskCardWorkflowStatus } from '@/components/tasks/task-card-workflow-status'
import { useTaskAgentPresentations } from '@/components/tasks/use-task-agent-presentations'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useRepoStore } from '@/services/repo-store'
import { RUNNING_COLOR, UNREAD_COLOR } from '@/utils/task-status-colors'
import { formatTime } from '@/utils/time-format'

interface TaskCardProps {
  task: TaskConfig
  isUnread: boolean
  onClick: () => void
}

function getTaskDotColor(
  status: TaskConfig['status'],
  isUnread: boolean,
  hasRunningAgent: boolean,
): string {
  if (status === 'closed') return '#c7c7cc'
  if (isUnread) return UNREAD_COLOR
  if (hasRunningAgent) return RUNNING_COLOR
  return '#8e8e93'
}

export function TaskCard({ task, isUnread, onClick }: TaskCardProps) {
  const timeDisplay = formatTime(task.lastEventId ? task.updatedAt : task.createdAt)
  const repos = useRepoStore((state) => state.repos)
  const repoName = repos.find((repo) => repo.id === task.repoId)?.name.trim() || '未知代码库'
  const { agents: agentStates, hasRunningAgent } = useTaskAgentPresentations(task)
  const hasAgentSession = agentStates.some((agent) => agent.presentation !== null)
  const dotColor = getTaskDotColor(task.status, isUnread, hasRunningAgent)

  return (
    <div
      role="button"
      aria-label={`打开任务 ${task.title}`}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }}
      className="w-full text-left active:bg-slate-50 transition-colors duration-100 cursor-pointer"
    >
      <div className="flex flex-col gap-1 px-4 py-3">
        <div className="flex items-start gap-2">
          <span
            aria-hidden="true"
            className="w-2 h-2 rounded-full shrink-0 mt-[7px]"
            style={{ backgroundColor: dotColor }}
          />
          <span
            className={`text-[16px] leading-snug truncate ${
              isUnread ? 'font-semibold text-slate-900' : 'font-medium text-slate-900'
            }`}
          >
            {task.title}
          </span>
        </div>

        <div className="task-card-metadata-row flex min-w-0 items-center gap-2 pl-4 text-[12px] text-slate-400">
          <span className="flex min-w-0 flex-1 items-center font-medium tabular-nums">
            <span className="truncate">{repoName}</span>
            <span className="shrink-0">#{task.id}</span>
          </span>
          <TaskCardWorkflowStatus task={task} timeDisplay={timeDisplay} />
        </div>

        {hasAgentSession && (
          <div className="task-card-agent-row flex min-h-[18px] min-w-0 items-center gap-2 pl-4 text-[12px] text-slate-400">
            <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              <TaskAgentSessionBadges agents={agentStates} />
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
