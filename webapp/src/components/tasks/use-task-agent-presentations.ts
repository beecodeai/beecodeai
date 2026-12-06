import { useMemo } from 'react'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { useAgentStore } from '@/services/agent-store'
import { getKnownComputerReachability } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import {
  deriveSessionPresentation,
  type SessionPresentation,
} from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'

export interface TaskAgentPresentation {
  id: number
  name: string
  presentation: SessionPresentation | null
}

export function useTaskAgentPresentations(
  task: Pick<TaskConfig, 'id' | 'agentIds' | 'pausedAgentIds' | 'status'>,
): {
  agents: TaskAgentPresentation[]
  hasRunningAgent: boolean
} {
  const sessionById = useSessionStore((state) => state.sessionById)
  const latestSessionIdByTaskAgent = useSessionStore((state) => state.latestSessionIdByTaskAgent)
  const computers = useComputerStore((state) => state.computers)
  const configuredAgents = useAgentStore((state) => state.agents)
  // 已关闭任务的卡片不展示智能体状态：关闭后会话只剩终态（在明细里可查），卡片上再逐个显示
  // 「已关闭」没有增量信息；而且关闭后不再同步会话摘要，缓存里的旧快照可能是「空闲/运行中」。
  const showSessionState = task.status !== 'closed'
  const agents = useMemo(
    () =>
      [...task.agentIds, ...task.pausedAgentIds].map((agentId) => {
        const latestId = showSessionState
          ? latestSessionIdByTaskAgent[`${task.id}:${agentId}`]
          : undefined
        const session = latestId ? sessionById[latestId] : undefined
        return {
          id: agentId,
          name: configuredAgents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
          presentation: session
            ? deriveSessionPresentation({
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
            : null,
        }
      }),
    [
      configuredAgents,
      computers,
      latestSessionIdByTaskAgent,
      sessionById,
      showSessionState,
      task.agentIds,
      task.id,
      task.pausedAgentIds,
    ],
  )

  return {
    agents,
    hasRunningAgent: agents.some((agent) => agent.presentation?.isObservedActive),
  }
}
