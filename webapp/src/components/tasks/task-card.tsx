import {
  AlertTriangle,
  AtSign,
  CornerDownRight,
  UserRound,
  UserRoundCheck,
  UserRoundPen,
} from 'lucide-react'
import { TaskAgentSessionBadges } from '@/components/tasks/task-agent-session-badges'
import { TaskCardWorkflowStatus } from '@/components/tasks/task-card-workflow-status'
import { useTaskAgentPresentations } from '@/components/tasks/use-task-agent-presentations'
import { taskRepoLabel } from '@/lib/display-labels.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { type TaskCardTimeBasis, taskCardTime } from '@/lib/task-state.js'
import { cn } from '@/lib/utils'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { useUserStore } from '@/services/user-store'
import { UNREAD_COLOR } from '@/utils/task-status-colors'
import { formatTime } from '@/utils/time-format'

interface TaskCardProps {
  task: TaskConfig
  isUnread: boolean
  /** 未读区间里有直接 @ 我（未读 @ 优先于未读点显示） */
  isMentioned?: boolean
  isActive?: boolean
  /** 时间显示口径：本分组按什么排的序，就显示什么时间。 */
  timeBasis: TaskCardTimeBasis
  onClick: () => void
}

export function TaskCard({
  task,
  isUnread,
  isMentioned,
  isActive,
  timeBasis,
  onClick,
}: TaskCardProps) {
  const lastReadEventId = useTaskStore((state) => state.lastReadEventId[task.id] ?? 0)
  const lastReadEventAt = useTaskStore((state) => state.lastReadEventAt[task.id])
  const timeDisplay = formatTime(
    taskCardTime(task, timeBasis, { watermark: lastReadEventId, readAt: lastReadEventAt }),
  )
  const repoName = useRepoStore((state) =>
    task.repoId === null ? undefined : state.getRepo(task.repoId),
  )?.name
  const repoLabel = taskRepoLabel(task, repoName)
  const getUser = useUserStore((state) => state.getUser)
  const { agents: agentStates } = useTaskAgentPresentations(task)
  const hasAgentSession = agentStates.some((agent) => agent.presentation !== null)
  const ownerAccessDenied = task.ownerAccessDenied === true

  return (
    <div
      role="button"
      aria-label={`打开任务 ${task.title}`}
      data-active={isActive || undefined}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }}
      className={cn(
        'relative w-full text-left active:bg-slate-50 transition-colors duration-100 cursor-pointer',
        isActive && 'bg-primary/5',
      )}
    >
      {isActive && (
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-primary" />
      )}
      <div className="flex flex-col gap-1 px-4 py-3">
        <div className="flex min-w-0 items-center">
          <span className="flex min-w-0 items-center gap-1.5">
            {task.parentTaskId !== null && (
              <CornerDownRight size={14} className="shrink-0 text-slate-400" aria-hidden="true" />
            )}
            <span
              className={`min-w-0 text-scroll text-[16px] leading-snug ${
                isUnread ? 'font-semibold text-slate-900' : 'font-medium text-slate-900'
              }`}
            >
              {task.title}
            </span>
            {isMentioned ? (
              <AtSign
                size={14}
                aria-hidden="true"
                data-testid="task-mention-mark"
                className="relative -top-0.5 shrink-0"
                style={{ color: UNREAD_COLOR }}
              />
            ) : isUnread ? (
              <span
                aria-hidden="true"
                data-testid="task-unread-dot"
                className="block h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: UNREAD_COLOR }}
              />
            ) : null}
          </span>
        </div>

        <div className="task-card-metadata-row flex min-w-0 items-center gap-2 text-[12px] text-slate-400">
          <span className="flex min-w-0 flex-1 items-center font-medium tabular-nums">
            <span className="truncate">{repoLabel}</span>
            <span className="shrink-0">#{task.id}</span>
          </span>
          <TaskCardWorkflowStatus task={task} timeDisplay={timeDisplay} />
        </div>

        <div
          className={cn(
            'task-card-responsible-row flex min-h-[18px] min-w-0 items-center gap-2 text-[13px] font-medium leading-[14px]',
            ownerAccessDenied ? 'text-amber-700' : 'text-slate-400',
          )}
        >
          <span className="flex shrink-0 items-center gap-1">
            {task.ownerUserId != null ? (
              <>
                {ownerAccessDenied ? (
                  <AlertTriangle
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    aria-label="负责人已失权"
                  />
                ) : (
                  <UserRoundCheck
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    aria-label="负责人"
                  />
                )}
                <span className="max-w-[8rem] truncate">
                  {getUser(task.ownerUserId)?.displayName ?? '未知用户'}
                </span>
              </>
            ) : task.createdByUserId != null ? (
              // 没有负责人时显示创建人（笔形图标区分），都没有才是「未指派」。
              <>
                <UserRoundPen size={14} strokeWidth={1.8} aria-hidden="true" aria-label="创建人" />
                <span className="max-w-[8rem] truncate">
                  {getUser(task.createdByUserId)?.displayName ?? '未知用户'}
                </span>
              </>
            ) : (
              <>
                <UserRound aria-label="未指派" size={14} strokeWidth={1.8} aria-hidden="true" />
                <span className="max-w-[8rem] truncate">未指派</span>
              </>
            )}
          </span>
          {hasAgentSession && (
            <span className="task-card-agent-row flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              <TaskAgentSessionBadges agents={agentStates} />
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
