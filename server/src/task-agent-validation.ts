import { eq, inArray } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import { agents, computers, type repos } from './db/schema.js'
import { RpcError } from './rpc.js'
import type { TaskTransaction } from './task-events.js'

export async function validateRunnableAgents(
  tx: TaskTransaction,
  repo: typeof repos.$inferSelect,
  agentIds: number[],
): Promise<void> {
  const uniqueIds = [...new Set(agentIds)]
  if (uniqueIds.length === 0) return
  const rows = await tx
    .select({ id: agents.id, computerId: agents.computerId, deletedAt: computers.deletedAt })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(inArray(agents.id, uniqueIds))
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const agentId of uniqueIds) {
    const agent = byId.get(agentId)
    if (!agent) objectNotFound('agent', agentId)
    if (agent.deletedAt !== null)
      throw new RpcError('ComputerDeleted', 'Computer is deleted', {
        computerId: agent.computerId,
      })
    if (repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
      throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
        repoId: repo.id,
        repoComputerId: repo.computerId,
        agentId,
        agentComputerId: agent.computerId,
      })
  }
}
