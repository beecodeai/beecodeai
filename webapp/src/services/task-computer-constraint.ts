import type { RepoType } from '@/lib/schemas/repos-api.js'

interface AgentComputerAssignment {
  id: number
  computerId: number
}

interface TaskComputerConstraintInput {
  repo: { repoType: RepoType; computerId: number | null }
  agents: AgentComputerAssignment[]
  activeAgentIds: number[]
  pausedAgentIds: number[]
  executorAgentId: number | null
  reviewerAgentId: number | null
}

export interface TaskComputerConstraintViolation {
  agentId: number
  agentComputerId: number | null
  repoComputerId: number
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
  activeAgentIds: number[]
  pausedAgentIds: number[]
  executorAgentId: number | null
  reviewerAgentId: number | null
}

type CanonicalTaskAgentChange =
  | { action: 'assign_agent'; agentId: number }
  | { action: 'pause_agent'; agentId: number }
  | { action: 'resume_agent'; agentId: number }
  | { action: 'remove_agent'; agentId: number }
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; toAgentId: number }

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
      paused.delete(change.agentId)
      active.add(change.agentId)
    } else if (change.action === 'pause_agent') {
      active.delete(change.agentId)
      paused.add(change.agentId)
    } else if (change.action === 'remove_agent') {
      active.delete(change.agentId)
      paused.delete(change.agentId)
      if (executorAgentId === change.agentId) executorAgentId = null
      if (reviewerAgentId === change.agentId) reviewerAgentId = null
    } else if (change.role === 'executor') executorAgentId = change.toAgentId
    else reviewerAgentId = change.toAgentId
  }
  return {
    activeAgentIds: [...active],
    pausedAgentIds: [...paused],
    executorAgentId,
    reviewerAgentId,
  }
}
