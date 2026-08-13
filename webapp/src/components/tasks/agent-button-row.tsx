/**
 * AgentButtonRow — Task 详情页的中心 Session 投影列表。
 *
 * desired、last-known 及其记录时间分别展示；last-known 绝不解释为 Agent 当前状态。
 */
import { memo, useMemo } from 'react'
import { formatSessionLastKnownStatus } from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'

interface AgentButtonRowProps {
  taskId: string
  onAgentClick?: (sessionId: string) => void
}

export const AgentButtonRow = memo(function AgentButtonRow({
  taskId,
  onAgentClick,
}: AgentButtonRowProps) {
  const sessionsMap = useSessionStore((state) => state.sessions)
  const sessions = useMemo(
    () => (sessionsMap[taskId] ?? []).toSorted((left, right) => right.createdAt - left.createdAt),
    [sessionsMap, taskId],
  )

  if (sessions.length === 0) return null

  return (
    <div className="shrink-0 bg-white border-b border-slate-100">
      <div className="flex items-center gap-2 px-4 py-2 overflow-x-auto scrollbar-hide">
        {sessions.map((session) => (
          <button
            key={session.id}
            type="button"
            className="shrink-0 rounded-lg border border-slate-200 px-3 py-1.5 text-left"
            onClick={() => onAgentClick?.(session.id)}
          >
            <span className="block text-[13px] font-medium text-slate-800">{session.agentId}</span>
            <span className="block text-[11px] text-slate-500">
              目标：{session.desiredState === 'active' ? '运行' : '结束'}
            </span>
            <span className="block text-[11px] text-slate-500">
              {formatSessionLastKnownStatus(session.lastStatus, session.lastStatusAt)}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
})
