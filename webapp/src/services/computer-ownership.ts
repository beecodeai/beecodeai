import type { Computer } from '@/lib/schemas/computers-api'
import type { SessionDesiredReason } from '@/lib/schemas/sessions'
import type { ComputerReachability } from '@/services/session-lifecycle'

export interface ComputerOwnedAgent {
  id: number
  computerId: number
  name: string
  order: number | null
}

export function sortAgentsByOrderAndName<T extends Pick<ComputerOwnedAgent, 'name' | 'order'>>(
  agents: T[],
): T[] {
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort(
      (a, b) =>
        (a.agent.order ?? Number.POSITIVE_INFINITY) - (b.agent.order ?? Number.POSITIVE_INFINITY) ||
        a.agent.name.localeCompare(b.agent.name, 'zh-CN') ||
        a.index - b.index,
    )
    .map(({ agent }) => agent)
}

export function getComputerLabel(computerId: number, computers: Computer[]): string {
  const computer = computers.find((item) => item.id === computerId)
  if (!computer) return '未知 Computer'
  return computer.deletedAt === null ? computer.name : `${computer.name}（已删除）`
}

export function getComputerOwnedAgentLabel(
  agent: Pick<ComputerOwnedAgent, 'id' | 'name' | 'computerId'>,
  computers: Computer[],
): string {
  return `${getComputerLabel(agent.computerId, computers)} / ${agent.name}`
}

export function groupAgentsByComputer<T extends ComputerOwnedAgent>(
  agents: T[],
  computers: Computer[],
): Array<{ computerId: number; label: string; agents: T[] }> {
  const groups = new Map<number, T[]>()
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
          a.id - b.id,
      ),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en-US') || a.computerId - b.computerId)
}

/**
 * 当前用户名下、未软删的电脑。
 * userId 为空时不匹配任何电脑——包括 ownerUserId 为空的遗留机器，避免把无主机器当成「我的」。
 */
export function filterMyComputers(computers: Computer[], userId: number | null): Computer[] {
  if (userId === null) return []
  return computers.filter(
    (computer) => computer.deletedAt === null && computer.ownerUserId === userId,
  )
}

/** 默认选中的电脑：最近活跃优先，其次最近创建。 */
export function pickDefaultComputer(computers: Computer[]): Computer | null {
  let best: Computer | null = null
  for (const computer of computers) {
    const seen = computer.lastSeenAt ?? 0
    const bestSeen = best?.lastSeenAt ?? 0
    if (
      best === null ||
      seen > bestSeen ||
      (seen === bestSeen && computer.createdAt > best.createdAt)
    ) {
      best = computer
    }
  }
  return best
}

export function getKnownComputerReachability(
  computerId: number,
  computers: Computer[],
  desiredReason?: SessionDesiredReason,
): ComputerReachability {
  if (desiredReason === 'computer_deleted') return 'deleted'
  const computer = computers.find((item) => item.id === computerId)
  if (!computer || computer.deletedAt !== null) return computer ? 'deleted' : 'unknown'
  return computer.reachability
}
