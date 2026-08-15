import type { Computer } from '@/lib/schemas/computers-rest'
import type { SessionDesiredReason } from '@/lib/schemas/sessions'
import type { ComputerReachability } from '@/services/session-lifecycle'

export interface ComputerOwnedAgent {
  id: string
  computerId: string
  order: number | null
}

export function getComputerLabel(computerId: string, computers: Computer[]): string {
  const computer = computers.find((item) => item.id === computerId)
  if (!computer) return `${computerId}（未知 Computer）`
  return computer.deletedAt === null ? computer.displayName : `${computer.displayName}（已删除）`
}

export function getComputerOwnedAgentLabel(
  agent: Pick<ComputerOwnedAgent, 'id' | 'computerId'>,
  computers: Computer[],
): string {
  return `${getComputerLabel(agent.computerId, computers)} / ${agent.id}`
}

export function groupAgentsByComputer<T extends ComputerOwnedAgent>(
  agents: T[],
  computers: Computer[],
): Array<{ computerId: string; label: string; agents: T[] }> {
  const groups = new Map<string, T[]>()
  for (const agent of agents) {
    const group = groups.get(agent.computerId) ?? []
    group.push(agent)
    groups.set(agent.computerId, group)
  }
  return [...groups.entries()]
    .map(([computerId, values]) => ({
      computerId,
      label: getComputerLabel(computerId, computers),
      agents: values.sort(
        (a, b) =>
          (a.order ?? Number.POSITIVE_INFINITY) - (b.order ?? Number.POSITIVE_INFINITY) ||
          a.id.localeCompare(b.id),
      ),
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.computerId.localeCompare(b.computerId))
}

export function getKnownComputerReachability(
  computerId: string,
  computers: Computer[],
  desiredReason?: SessionDesiredReason,
): ComputerReachability {
  if (desiredReason === 'computer_deleted') return 'deleted'
  const computer = computers.find((item) => item.id === computerId)
  return computer?.deletedAt != null ? 'deleted' : 'unknown'
}
