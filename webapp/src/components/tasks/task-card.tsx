import { TaskAgentSessionBadges } from '@/components/tasks/task-agent-session-badges'
import { useTaskAgentPresentations } from '@/components/tasks/use-task-agent-presentations'
import { formatTaskReference } from '@/lib/display-labels'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useRepoStore } from '@/services/repo-store'
import { RUNNING_COLOR, UNREAD_COLOR } from '@/utils/task-status-colors'
import { formatTime } from '@/utils/time-format'

interface TaskCardProps {
  task: TaskConfig
  isUnread: boolean
  commentPreview: string | null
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

export function TaskCard({ task, isUnread, commentPreview, onClick }: TaskCardProps) {
  const timeDisplay = formatTime(task.lastEventId ? task.updatedAt : task.createdAt)
  const repos = useRepoStore((state) => state.repos)
  const { agents: agentStates, loaded, error, hasRunningAgent } = useTaskAgentPresentations(task)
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

        <div className="flex items-center gap-1.5 text-[12px] text-slate-400 pl-4 truncate">
          <span className="shrink-0">
            {formatTaskReference(task.id, repos.find((repo) => repo.id === task.repoId)?.name)}
          </span>
          {agentStates.length > 0 && (
            <>
              <span className="text-slate-300">·</span>
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                <TaskAgentSessionBadges agents={agentStates} loaded={loaded} error={error} />
              </span>
            </>
          )}
          <span className="text-slate-300">·</span>
          <span className="shrink-0 ml-auto">{timeDisplay}</span>
        </div>

        {commentPreview && (
          <p className="text-[13px] text-slate-400 font-normal pl-4 truncate">{commentPreview}</p>
        )}
      </div>
    </div>
  )
}
