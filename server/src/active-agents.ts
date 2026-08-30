import { and, inArray, isNull } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { agents } from './db/schema.js'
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
