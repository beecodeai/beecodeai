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

export interface TaskAgentMembership {
  activeAgentIds: string[]
  pausedAgentIds: string[]
  executorAgentId: string | null
  reviewerAgentId: string | null
}

type CanonicalTaskAgentChange =
  | { action: 'assign_agent'; agent_id: string }
  | { action: 'pause_agent'; agent_id: string }
  | { action: 'resume_agent'; agent_id: string }
  | { action: 'remove_agent'; agent_id: string }
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; to_agent_id: string }

export function applyTaskAgentChanges(
  membership: TaskAgentMembership,
  changes: CanonicalTaskAgentChange[],
): TaskAgentMembership {
  const active = new Set(membership.activeAgentIds)
  const paused = new Set(membership.pausedAgentIds)
  let executorAgentId = membership.executorAgentId
  let reviewerAgentId = membership.reviewerAgentId
  for (const change of changes) {
    if (change.action === 'assign_agent' || change.action === 'resume_agent') {
      paused.delete(change.agent_id)
      active.add(change.agent_id)
    } else if (change.action === 'pause_agent') {
      active.delete(change.agent_id)
      paused.add(change.agent_id)
    } else if (change.action === 'remove_agent') {
      active.delete(change.agent_id)
      paused.delete(change.agent_id)
      if (executorAgentId === change.agent_id) executorAgentId = null
      if (reviewerAgentId === change.agent_id) reviewerAgentId = null
    } else if (change.role === 'executor') executorAgentId = change.to_agent_id
    else reviewerAgentId = change.to_agent_id
  }
  return {
    activeAgentIds: [...active],
    pausedAgentIds: [...paused],
    executorAgentId,
    reviewerAgentId,
  }
}
