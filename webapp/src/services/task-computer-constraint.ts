import type { RepoType } from '@/lib/schemas/repos-rest.js'

interface AgentComputerAssignment {
  id: string
  computerId: string
}

interface TaskComputerConstraintInput {
  repo: { repoType: RepoType; computerId: string | null }
  agents: AgentComputerAssignment[]
  activeAgentIds: string[]
  pausedAgentIds: string[]
  executorAgentId: string | null
  reviewerAgentId: string | null
}

export interface TaskComputerConstraintViolation {
  agentId: string
  agentComputerId: string | null
  repoComputerId: string
}

export function validateTaskAgentComputerConstraint({
  repo,
  agents,
  activeAgentIds,
  pausedAgentIds,
  executorAgentId,
  reviewerAgentId,
}: TaskComputerConstraintInput): TaskComputerConstraintViolation | null {
  if (repo.repoType !== 'local_path' || !repo.computerId) return null
  const assignedIds = new Set([
    ...activeAgentIds,
    ...pausedAgentIds,
    ...(executorAgentId ? [executorAgentId] : []),
    ...(reviewerAgentId ? [reviewerAgentId] : []),
  ])
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  for (const agentId of assignedIds) {
    const agentComputerId = byId.get(agentId)?.computerId ?? null
    if (agentComputerId !== repo.computerId) {
      return { agentId, agentComputerId, repoComputerId: repo.computerId }
    }
  }
  return null
}
