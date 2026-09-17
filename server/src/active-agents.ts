import { and, eq, inArray, isNull } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers } from './db/schema.js'
import type { TaskTransaction } from './task-events.js'

export async function assertActiveAgentIds(
  db: ServerOrm | TaskTransaction,
  requestedIds: number[],
): Promise<void> {
  const ids = [...new Set(requestedIds)]
  if (ids.length === 0) return
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(inArray(agents.id, ids), isNull(agents.deletedAt)))
  const found = new Set(rows.map((row) => row.id))
  for (const id of ids) if (!found.has(id)) objectNotFound('agent', id)
}

/**
 * Repo Agent membership 的可用性判据：agent 行未软删，且其 Computer 存在且未软删。
 * 与 repo/get 的 status='active' 口径一致；不复用只检查 agents 的 assertActiveAgentIds
 * （后者被 task/recurring 共用，避免越界改 Task 行为）。
 */
export async function assertUsableRepoAgent(
  db: ServerOrm | TaskTransaction,
  agentId: number,
): Promise<void> {
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt), isNull(computers.deletedAt)))
    .limit(1)
  if (rows.length === 0) objectNotFound('agent', agentId)
}
