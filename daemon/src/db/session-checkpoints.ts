import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { MANAGED_RUNTIME_TYPES, type ManagedRuntimeType } from '../runtime/managed-runtime-manifest'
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
  /** 服务端会话的 createdAt；null = 不知道（迁移前的老行），不参与身份比对。 */
  sessionCreatedAt: number | null
}

function toCheckpoint(row: {
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: ManagedRuntimeType | null
  runtimeSessionId: string | null
  lastConsumedEventId: number
  sessionCreatedAt: number | null
}): SessionCheckpoint {
  return {
    sessionId: row.sessionId,
    taskId: row.taskId,
    agentId: row.agentId,
    runtimeType: row.runtimeType,
    runtimeSessionId: row.runtimeSessionId,
    lastConsumedEventId: row.lastConsumedEventId,
    sessionCreatedAt: row.sessionCreatedAt,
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
  /**
   * 服务端会话的 createdAt。只在新建行时写入；已存在的行不改身份
   * （见 bindSessionCheckpoint），老数据保持 null。
   */
  sessionCreatedAt?: number | null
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
        // 用量来源 = 受管引擎全集；不要另抄一份白名单（漏抄会让新引擎统计到但归不到任务）。
        inArray(sessionCheckpoints.runtimeType, [...MANAGED_RUNTIME_TYPES]),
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
    // 身份只在新建行时落库：已有行（含迁移前的老行）不补写，保持 null。
    tx.insert(sessionCheckpoints)
      .values({
        sessionId: binding.sessionId,
        sessionCreatedAt: binding.sessionCreatedAt ?? null,
      })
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

/** 删除一行断点（重置会话：清进度与运行环境绑定）。行不存在时静默。 */
export function deleteSessionCheckpoint(db: DrizzleDb, sessionId: number): void {
  db.delete(sessionCheckpoints).where(eq(sessionCheckpoints.sessionId, sessionId)).run()
}

/**
 * 把进度**下调**到服务端水位（只降不升）。
 *
 * 服务端数据回退（恢复旧备份）后，本机游标可能大于任务最大事件；不下调会让之后
 * 新生成的事件被 `id > 游标` 过滤掉，会话静默不再推进。这里不能复用
 * `advanceConsumedEventId`（它是 MAX 语义，只会升）。
 */
export function lowerConsumedEventId(db: DrizzleDb, sessionId: number, watermark: number): void {
  if (!Number.isSafeInteger(watermark) || watermark < 0)
    throw new RangeError('watermark must be a non-negative safe integer')
  db.update(sessionCheckpoints)
    .set({ lastConsumedEventId: watermark })
    .where(
      and(
        eq(sessionCheckpoints.sessionId, sessionId),
        sql`${sessionCheckpoints.lastConsumedEventId} > ${watermark}`,
      ),
    )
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
