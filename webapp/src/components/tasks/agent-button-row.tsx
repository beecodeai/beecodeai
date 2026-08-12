/**
 * AgentButtonRow — Agent 按钮行
 *
 * 任务详情页顶部一排可横向滚动的 Agent 状态按钮。
 * 最新的 Session 显示在左侧（一眼可见），较早的在右侧（需要滚动）。
 * 点击按钮跳转到 session 详情页。
 *
 * 显示的是 Session 状态，名称显示的是 AgentID。
 * 因为 Agent 没有状态，只有 Session 有状态。
 * AgentState 与 SessionConfig['status'] 保持一致，不需要映射。
 */

import { memo, useMemo } from 'react'
import { AgentStateBadge } from '@/components/agent-state-badge'
import { useSessionStore } from '@/services/session-store'
import { sessionLastStatusToAgentState } from '@/services/session-store-types.js'

interface AgentButtonRowProps {
  taskId: string
  onAgentClick?: (sessionId: string) => void
}

export const AgentButtonRow = memo(function AgentButtonRow({
  taskId,
  onAgentClick,
}: AgentButtonRowProps) {
  const sessionsMap = useSessionStore((s) => s.sessions)
  const sessions = useMemo(() => sessionsMap[taskId] ?? [], [sessionsMap, taskId])

  // 空闲时隐藏（无论是否重复任务）
  if (sessions.length === 0) {
    return null
  }

  // 按创建时间降序排列（最新在前），显示每个 session 的状态
  const items = sessions
    .map((session) => ({
      session,
      state: sessionLastStatusToAgentState(session.lastStatus),
    }))
    .sort((a, b) => b.session.createdAt - a.session.createdAt)

  return (
    <div className="shrink-0 bg-white border-b border-slate-100">
      <div className="flex items-center gap-2 px-4 py-2 overflow-x-auto scrollbar-hide">
        {items.map(({ session, state }) => (
          <AgentStateBadge
            key={session.id}
            state={state}
            name={session.agentId}
            size="md"
            onClick={() => onAgentClick?.(session.id)}
          />
        ))}
      </div>
    </div>
  )
})
