import { eq, sql } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { sessionCheckpoints } from './schema'

export interface SessionCheckpoint {
  session_id: string
  runtime_session_id: string | null
  last_consumed_event_id: number
}

function toCheckpoint(row: {
  sessionId: string
  runtimeSessionId: string | null
  lastConsumedEventId: number
}): SessionCheckpoint {
  return {
    session_id: row.sessionId,
    runtime_session_id: row.runtimeSessionId,
    last_consumed_event_id: row.lastConsumedEventId,
  }
}

export function getSessionCheckpoint(
  db: DrizzleDb,
  sessionId: string,
): SessionCheckpoint | undefined {
  const row = db
    .select()
    .from(sessionCheckpoints)
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .get()
  return row ? toCheckpoint(row) : undefined
}

export function getOrCreateSessionCheckpoint(db: DrizzleDb, sessionId: string): SessionCheckpoint {
  db.insert(sessionCheckpoints).values({ sessionId }).onConflictDoNothing().run()
  return getSessionCheckpoint(db, sessionId)!
}

export function setRuntimeSessionId(
  db: DrizzleDb,
  sessionId: string,
  runtimeSessionId: string,
): void {
  getOrCreateSessionCheckpoint(db, sessionId)
  db.update(sessionCheckpoints)
    .set({ runtimeSessionId })
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .run()
}

export function advanceConsumedEventId(db: DrizzleDb, sessionId: string, eventId: number): void {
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
  sessionId: string,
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
