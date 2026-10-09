import { memo, useMemo } from 'react'
import { SessionStateIndicator } from '@/components/session-state-indicator'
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
  const sessionIds = useSessionStore((state) => state.sessionIdsByTask[taskId])
  const sessionById = useSessionStore((state) => state.sessionById)
  const sessionsLoaded = useSessionStore((state) => state.loadedTaskIds[taskId] === true)
  const sessionsError = useSessionStore((state) => state.taskErrors[taskId])
  const hasMore = useSessionStore((state) => state.sessionHasMoreByTask[taskId] === true)
  const loadMoreSessions = useSessionStore((state) => state.loadMoreSessions)
  const computers = useComputerStore((state) => state.computers)
  const agents = useAgentStore((state) => state.agents)
  const sessions = useMemo(
    () => (sessionIds ?? []).map((id) => sessionById[id]).filter(Boolean),
    [sessionById, sessionIds],
  )

  if (!sessionsLoaded) {
    // 加载态占位与已加载态等高：chip 的 min-h-11 已提供 44px 触控目标，外层不再叠加纵向 padding
    return (
      <div className="shrink-0 flex min-h-11 items-center bg-white border-b border-slate-100 px-4">
        {sessionsError ? (
          <span className="text-xs font-medium text-red-600" title={sessionsError}>
            对话加载失败
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-slate-400">
            <span className="size-3 rounded-full bg-slate-200 animate-pulse" />
            对话加载中
          </span>
        )}
      </div>
    )
  }
  if (sessions.length === 0) return null

  return (
    <div className="shrink-0 bg-white border-b border-slate-100">
      {/* 纵向不加 padding：chip 的 min-h-11 已是 44px 触控目标，外层再加会把这段高度重复计算一次 */}
      <div className="flex min-h-11 items-center gap-2 px-4 overflow-x-auto scrollbar-hide">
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
            <SessionStateIndicator
              key={session.id}
              state={presentation.state}
              name={agents.find((agent) => agent.id === session.agentId)?.name ?? '已删除智能体'}
              detail={presentation.detail}
              reachability={presentation.reachability}
              onClick={onAgentClick ? () => onAgentClick(session.id) : undefined}
            />
          )
        })}
        {hasMore && (
          <button
            type="button"
            className="shrink-0 rounded-full border border-slate-200 px-3 py-1.5 text-xs font-medium text-primary"
            onClick={() => void loadMoreSessions(taskId)}
          >
            更多对话
          </button>
        )}
      </div>
    </div>
  )
})
