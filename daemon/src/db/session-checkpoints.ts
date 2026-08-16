import { eq, sql } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { sessionCheckpoints } from './schema'

export interface SessionCheckpoint {
  sessionId: number
  runtimeSessionId: string | null
  lastConsumedEventId: number
}

function toCheckpoint(row: {
  sessionId: number
  runtimeSessionId: string | null
  lastConsumedEventId: number
}): SessionCheckpoint {
  return {
    sessionId: row.sessionId,
    runtimeSessionId: row.runtimeSessionId,
    lastConsumedEventId: row.lastConsumedEventId,
  }
}

export function getSessionCheckpoint(
  db: DrizzleDb,
  sessionId: number,
): SessionCheckpoint | undefined {
  const row = db
    .select()
    .from(sessionCheckpoints)
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .get()
  return row ? toCheckpoint(row) : undefined
}

export function getOrCreateSessionCheckpoint(db: DrizzleDb, sessionId: number): SessionCheckpoint {
  db.insert(sessionCheckpoints).values({ sessionId }).onConflictDoNothing().run()
  return getSessionCheckpoint(db, sessionId)!
}

export function setRuntimeSessionId(
  db: DrizzleDb,
  sessionId: number,
  runtimeSessionId: string,
): void {
  getOrCreateSessionCheckpoint(db, sessionId)
  db.update(sessionCheckpoints)
    .set({ runtimeSessionId })
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .run()
}

export function advanceConsumedEventId(db: DrizzleDb, sessionId: number, eventId: number): void {
  if (!Number.isSafeInteger(eventId) || eventId < 0)
    throw new RangeError('eventId must be a non-negative safe integer')
  getOrCreateSessionCheckpoint(db, sessionId)
  db.update(sessionCheckpoints)
    .set({ lastConsumedEventId: sql`MAX(${sessionCheckpoints.lastConsumedEventId}, ${eventId})` })
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .run()
}

export function resetSessionCheckpointForFreshExecution(
  db: DrizzleDb,
  sessionId: number,
): SessionCheckpoint {
  return db.transaction((tx) => {
    tx.insert(sessionCheckpoints).values({ sessionId }).onConflictDoNothing().run()
    tx.update(sessionCheckpoints)
      .set({ runtimeSessionId: null, lastConsumedEventId: 0 })
      .where(eq(sessionCheckpoints.sessionId, sessionId))
      .run()
    const row = tx
      .select()
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, sessionId))
      .get()
    return toCheckpoint(row!)
  })
}
