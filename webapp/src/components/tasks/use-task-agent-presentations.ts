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

export function useTaskAgentPresentations(task: Pick<TaskConfig, 'id' | 'agentIds'>): {
  agents: TaskAgentPresentation[]
  loaded: boolean
  error: string | undefined
  hasRunningAgent: boolean
} {
  const sessionById = useSessionStore((state) => state.sessionById)
  const latestSessionIdByTaskAgent = useSessionStore((state) => state.latestSessionIdByTaskAgent)
  const taskLoaded = useSessionStore((state) => state.latestSummaryLoadedTaskIds[task.id] === true)
  const error = useSessionStore((state) => state.taskErrors[task.id])
  const computers = useComputerStore((state) => state.computers)
  const configuredAgents = useAgentStore((state) => state.agents)
  const loaded = taskLoaded
  const agents = useMemo(
    () =>
      task.agentIds.map((agentId) => {
        const latestId = latestSessionIdByTaskAgent[`${task.id}:${agentId}`]
        const session = latestId ? sessionById[latestId] : undefined
        return {
          id: agentId,
          name: configuredAgents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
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
    [configuredAgents, computers, latestSessionIdByTaskAgent, sessionById, task.agentIds, task.id],
  )

  return {
    agents,
    loaded,
    error,
    hasRunningAgent: loaded && agents.some((agent) => agent.presentation?.isObservedActive),
  }
}
