import { sql } from 'drizzle-orm'
import { searchOutbox, taskEvents } from '../db/schema.js'
import type { TaskTransaction } from '../task-events.js'

export type SearchSourceKind = 'task' | 'event' | 'attachment'

export async function enqueueSearchRefresh(
  tx: TaskTransaction,
  kind: SearchSourceKind,
  sourceId: number,
  at: number,
): Promise<void> {
  await tx.insert(searchOutbox).values({
    kind,
    sourceId,
    availableAt: at,
    createdAt: at,
  })
}

export async function enqueueSearchRefreshes(
  tx: TaskTransaction,
  sources: Array<{ kind: SearchSourceKind; sourceId: number }>,
  at: number,
): Promise<void> {
  if (sources.length === 0) return
  await tx.insert(searchOutbox).values(
    sources.map((source) => ({
      ...source,
      availableAt: at,
      createdAt: at,
    })),
  )
}

export async function isEventWithinSearchLimit(
  tx: TaskTransaction,
  taskId: number,
  eventId: number,
): Promise<boolean> {
  const result = await tx.execute<{ shouldIndex: boolean }>(sql`
    SELECT NOT EXISTS (
      SELECT 1
      FROM ${taskEvents}
      WHERE ${taskEvents.taskId} = ${taskId}
        AND ${taskEvents.id} < ${eventId}
      OFFSET 999 LIMIT 1
    ) AS "shouldIndex"
  `)
  return result.rows[0]?.shouldIndex === true
}
