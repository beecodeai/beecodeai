import { memo, useMemo } from 'react'
import { AgentStateBadge } from '@/components/agent-state-badge'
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
  const sessionsMap = useSessionStore((state) => state.sessions)
  const computers = useComputerStore((state) => state.computers)
  const agents = useAgentStore((state) => state.agents)
  const sessions = useMemo(
    () => (sessionsMap[taskId] ?? []).toSorted((left, right) => right.createdAt - left.createdAt),
    [sessionsMap, taskId],
  )

  if (sessions.length === 0) return null

  return (
    <div className="shrink-0 bg-white border-b border-slate-100">
      <div className="flex items-center gap-2 px-4 py-2 overflow-x-auto scrollbar-hide">
        {sessions.map((session) => {
          const presentation = deriveSessionPresentation({
            desiredState: session.desiredState,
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
              <AgentStateBadge
                state={presentation.badgeState}
                name={agents.find((agent) => agent.id === session.agentId)?.name ?? '已删除 Agent'}
                size="md"
                label={presentation.badgeLabel}
                reachability={presentation.reachability}
              />
            </button>
          )
        })}
      </div>
    </div>
  )
})
