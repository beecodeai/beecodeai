import { memo, useMemo } from 'react'
import { SessionStateBadge } from '@/components/session-state-badge'
import { useAgentStore } from '@/services/agent-store'
import { getKnownComputerReachability } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { deriveSessionPresentation } from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'

interface AgentButtonRowProps {
  taskId: number
  onAgentClick?: (sessionId: number) => void
}

export const AgentButtonRow = memo(function AgentButtonRow({
  taskId,
  onAgentClick,
}: AgentButtonRowProps) {
  const taskSessions = useSessionStore((state) => state.sessions[taskId])
  const sessionsLoaded = useSessionStore((state) => state.loadedTaskIds[taskId] === true)
  const sessionsError = useSessionStore((state) => state.taskErrors[taskId])
  const computers = useComputerStore((state) => state.computers)
  const agents = useAgentStore((state) => state.agents)
  const sessions = useMemo(
    () => (taskSessions ?? []).toSorted((left, right) => right.createdAt - left.createdAt),
    [taskSessions],
  )

  if (!sessionsLoaded) {
    return (
      <div className="shrink-0 bg-white border-b border-slate-100 px-4 py-2">
        {sessionsError ? (
          <span className="text-xs font-medium text-red-600" title={sessionsError}>
            Session 加载失败
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-slate-400">
            <span className="size-3 rounded-full bg-slate-200 animate-pulse" />
            Session 加载中
          </span>
        )}
      </div>
    )
  }
  if (sessions.length === 0) return null

  return (
    <div className="shrink-0 bg-white border-b border-slate-100">
      <div className="flex items-center gap-2 px-4 py-2 overflow-x-auto scrollbar-hide">
        {sessions.map((session) => {
          const presentation = deriveSessionPresentation({
            desiredState: session.desiredState,
            desiredReason: session.desiredReason,
            lastStatus: session.lastStatus,
            lastStatusAt: session.lastStatusAt,
            reachability: getKnownComputerReachability(
              session.computerId,
              computers,
              session.desiredReason,
            ),
          })
          return (
            <button
              key={session.id}
              type="button"
              className="shrink-0 rounded-full px-2 py-1"
              onClick={() => onAgentClick?.(session.id)}
            >
              <SessionStateBadge
                state={presentation.state}
                name={agents.find((agent) => agent.id === session.agentId)?.name ?? '已删除 Agent'}
                size="md"
                label={presentation.label}
                detail={presentation.detail}
                reachability={presentation.reachability}
              />
            </button>
          )
        })}
      </div>
    </div>
  )
})
