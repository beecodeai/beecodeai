import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { ManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import type { DrizzleDb } from './database'
import { sessionCheckpoints } from './schema'

/**
 * 本机 resume 事实，永久保留（不随任务关闭清理）。
 *
 * 注意：会话消息库（session-stores）会在任务关闭满 365 天后过期删除，所以**行可能指向
 * 已经不存在的 session / 消息库**——读取方不得假设 store 存在，也不要据此反推可读性。
 */
export interface SessionCheckpoint {
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: ManagedRuntimeType | null
  runtimeSessionId: string | null
  lastConsumedEventId: number
}

function toCheckpoint(row: {
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: ManagedRuntimeType | null
  runtimeSessionId: string | null
  lastConsumedEventId: number
}): SessionCheckpoint {
  return {
    sessionId: row.sessionId,
    taskId: row.taskId,
    agentId: row.agentId,
    runtimeType: row.runtimeType,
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

export interface SessionCheckpointBinding {
  sessionId: number
  taskId: number
  agentId: number
  runtimeType: ManagedRuntimeType
  runtimeSessionId: string
}

export type SessionCheckpointOwnership = Omit<SessionCheckpointBinding, 'runtimeSessionId'>

export interface UsageSessionBinding {
  id: number
  taskId: number
  agentId: number
  runtimeType: string
  runtimeSessionId: string
}

export function listUsageSessionBindings(db: DrizzleDb): UsageSessionBinding[] {
  return db
    .select({
      id: sessionCheckpoints.sessionId,
      taskId: sessionCheckpoints.taskId,
      agentId: sessionCheckpoints.agentId,
      runtimeType: sessionCheckpoints.runtimeType,
      runtimeSessionId: sessionCheckpoints.runtimeSessionId,
    })
    .from(sessionCheckpoints)
    .where(
      and(
        isNotNull(sessionCheckpoints.taskId),
        isNotNull(sessionCheckpoints.agentId),
        inArray(sessionCheckpoints.runtimeType, [
          'claude',
          'codex',
          'opencode',
          'goose',
          'pi',
          'qwencode',
          'kimicode',
          'deepseekharness',
        ]),
        isNotNull(sessionCheckpoints.runtimeSessionId),
      ),
    )
    .all() as UsageSessionBinding[]
}

function sameBinding(checkpoint: SessionCheckpoint, binding: SessionCheckpointBinding): boolean {
  return (
    checkpoint.sessionId === binding.sessionId &&
    checkpoint.taskId === binding.taskId &&
    checkpoint.agentId === binding.agentId &&
    checkpoint.runtimeType === binding.runtimeType &&
    checkpoint.runtimeSessionId === binding.runtimeSessionId
  )
}

export function bindSessionCheckpoint(
  db: DrizzleDb,
  binding: SessionCheckpointBinding,
): SessionCheckpoint {
  return db.transaction((tx) => {
    tx.insert(sessionCheckpoints)
      .values({ sessionId: binding.sessionId })
      .onConflictDoNothing()
      .run()

    const owner = tx
      .select({ sessionId: sessionCheckpoints.sessionId })
      .from(sessionCheckpoints)
      .where(
        and(
          eq(sessionCheckpoints.runtimeType, binding.runtimeType),
          eq(sessionCheckpoints.runtimeSessionId, binding.runtimeSessionId),
        ),
      )
      .get()
    if (owner && owner.sessionId !== binding.sessionId)
      throw new Error(
        `Runtime identity is already bound to session ${owner.sessionId}: ${binding.runtimeType}/${binding.runtimeSessionId}`,
      )

    const current = tx
      .select()
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, binding.sessionId))
      .get()!
    const checkpoint = toCheckpoint(current)
    if (sameBinding(checkpoint, binding)) return checkpoint
    if (
      checkpoint.taskId !== null ||
      checkpoint.agentId !== null ||
      checkpoint.runtimeType !== null ||
      checkpoint.runtimeSessionId !== null
    )
      throw new Error(`Checkpoint binding conflict for session ${binding.sessionId}`)

    const updated = tx
      .update(sessionCheckpoints)
      .set({
        taskId: binding.taskId,
        agentId: binding.agentId,
        runtimeType: binding.runtimeType,
        runtimeSessionId: binding.runtimeSessionId,
      })
      .where(
        and(
          eq(sessionCheckpoints.sessionId, binding.sessionId),
          isNull(sessionCheckpoints.taskId),
          isNull(sessionCheckpoints.agentId),
          isNull(sessionCheckpoints.runtimeType),
          isNull(sessionCheckpoints.runtimeSessionId),
        ),
      )
      .returning({ sessionId: sessionCheckpoints.sessionId })
      .get()
    if (!updated) throw new Error(`Checkpoint binding conflict for session ${binding.sessionId}`)
    return toCheckpoint(
      tx
        .select()
        .from(sessionCheckpoints)
        .where(eq(sessionCheckpoints.sessionId, binding.sessionId))
        .get()!,
    )
  })
}

export function assertSessionCheckpointOwnership(
  db: DrizzleDb,
  ownership: SessionCheckpointOwnership,
): string | null {
  const checkpoint = getSessionCheckpoint(db, ownership.sessionId)
  if (!checkpoint) return null
  const bindingValues = [
    checkpoint.taskId,
    checkpoint.agentId,
    checkpoint.runtimeType,
    checkpoint.runtimeSessionId,
  ]
  if (bindingValues.every((value) => value === null)) return null
  if (
    checkpoint.taskId !== ownership.taskId ||
    checkpoint.agentId !== ownership.agentId ||
    checkpoint.runtimeType !== ownership.runtimeType ||
    checkpoint.runtimeSessionId === null
  )
    throw new Error(`Checkpoint ownership conflict for session ${ownership.sessionId}`)
  return checkpoint.runtimeSessionId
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
