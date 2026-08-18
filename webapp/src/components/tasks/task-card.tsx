import { useMemo } from 'react'
import { AgentStateBadge } from '@/components/agent-state-badge'
import { formatTaskReference } from '@/lib/display-labels'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useAgentStore } from '@/services/agent-store'
import { getKnownComputerReachability } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import {
  deriveSessionPresentation,
  getLatestSessionProjection,
} from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'
import { RUNNING_COLOR, UNREAD_COLOR } from '@/utils/agent-state'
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
  const taskSessions = useSessionStore((state) => state.sessions[task.id])
  const computers = useComputerStore((state) => state.computers)
  const agents = useAgentStore((state) => state.agents)
  const repos = useRepoStore((state) => state.repos)
  const agentStates = useMemo(
    () =>
      task.agentIds.map((agentId) => {
        const session = getLatestSessionProjection(taskSessions ?? [], agentId)
        const presentation = session
          ? deriveSessionPresentation({
              desiredState: session.desiredState,
              lastStatus: session.lastStatus,
              lastStatusAt: session.lastStatusAt,
              reachability: getKnownComputerReachability(
                session.computerId,
                computers,
                session.desiredReason,
              ),
            })
          : null
        return {
          id: agentId,
          name: agents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
          presentation,
        }
      }),
    [agents, computers, task.agentIds, taskSessions],
  )
  const hasRunningAgent = agentStates.some((agent) => agent.presentation?.isObservedActive)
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
                {agentStates.map(({ id, name, presentation }) => (
                  <AgentStateBadge
                    key={id}
                    state={presentation?.badgeState ?? 'not-running'}
                    name={name}
                    label={presentation?.badgeLabel ?? '无 Session'}
                    reachability={presentation?.reachability}
                  />
                ))}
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
