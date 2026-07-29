/**
 * Sessions 数据库操作 — CRUD
 *
 * Session ID 使用 UUID，关联 task 和 agent。
 * 用 ended_at IS NULL/NOT NULL 区分活跃与已结束。
 * 运行时状态由 Registry 管理（唯一状态源）。
 */
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { sessions } from './schema'

export interface SessionRow {
  id: string
  task_id: string
  agent_id: string
  workdir: string
  /** Runtime 类型（冗余 agents.runtime_type，方便 session 级查询） */
  runtime_type: string
  /** 外部 Runtime 分配的会话 ID */
  runtime_session_id: string | null
  last_consumed_event_id: number
  created_at: number
  ended_at: number | null
  /** 结束原因：NULL=未结束/历史数据, 'closed'=正常关闭, 'failed'=启动失败, 'abandoned'=用户废弃 */
  ended_reason: string | null
}

/** drizzle 查询结果行类型 */
type SessionDbRow = {
  id: string
  taskId: string
  agentId: string
  workdir: string
  runtimeType: string
  runtimeSessionId: string | null
  lastConsumedEventId: number
  createdAt: number
  endedAt: number | null
  endedReason: string | null
}

/** 将 drizzle 查询结果映射为 SessionRow（snake_case） */
function toSessionRow(row: SessionDbRow): SessionRow {
  return {
    id: row.id,
    task_id: row.taskId,
    agent_id: row.agentId,
    workdir: row.workdir,
    runtime_type: row.runtimeType,
    runtime_session_id: row.runtimeSessionId ?? null,
    last_consumed_event_id: row.lastConsumedEventId ?? 0,
    created_at: row.createdAt,
    ended_at: row.endedAt,
    ended_reason: row.endedReason ?? null,
  }
}

export interface SessionFilters {
  taskId?: string
  agentId?: string
}

export function listSessions(db: DrizzleDb, filters?: SessionFilters): SessionRow[] {
  const conditions = []
  if (filters?.taskId) {
    conditions.push(eq(sessions.taskId, filters.taskId))
  }
  if (filters?.agentId) {
    conditions.push(eq(sessions.agentId, filters.agentId))
  }

  const query =
    conditions.length > 0
      ? db
          .select()
          .from(sessions)
          .where(and(...conditions))
      : db.select().from(sessions)

  const rows = query.orderBy(desc(sessions.createdAt)).all() as SessionDbRow[]
  return rows.map(toSessionRow)
}

export function getSession(db: DrizzleDb, id: string): SessionRow | undefined {
  const row = db.select().from(sessions).where(eq(sessions.id, id)).get() as
    | SessionDbRow
    | undefined
  return row ? toSessionRow(row) : undefined
}

interface CreateSessionData {
  id: string
  task_id: string
  agent_id: string
  workdir: string
  /** Runtime 类型（冗余 agents.runtime_type，默认 'claude'） */
  runtime_type?: string
}

export interface SessionClaim {
  session: SessionRow
  created: boolean
}

export function createSession(db: DrizzleDb, data: CreateSessionData): SessionRow {
  const now = Date.now()
  db.insert(sessions)
    .values({
      id: data.id,
      taskId: data.task_id,
      agentId: data.agent_id,
      workdir: data.workdir,
      runtimeType: data.runtime_type ?? 'claude',
      createdAt: now,
    })
    .run()
  return getSession(db, data.id)!
}

/** Atomically claim the single unfinished session slot for a task-agent pair. */
export function claimUnfinishedSession(db: DrizzleDb, data: CreateSessionData): SessionClaim {
  const now = Date.now()
  const inserted = db
    .insert(sessions)
    .values({
      id: data.id,
      taskId: data.task_id,
      agentId: data.agent_id,
      workdir: data.workdir,
      runtimeType: data.runtime_type ?? 'claude',
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: sessions.id })
    .get()
  const session = listUnfinishedSessionsByAgentTask(db, data.agent_id, data.task_id)[0]
  if (!session) throw new Error(`Failed to claim session slot for ${data.task_id}/${data.agent_id}`)
  return { session, created: inserted?.id === data.id }
}

export function closeSession(db: DrizzleDb, id: string): SessionRow | undefined {
  const row = db
    .update(sessions)
    .set({ endedAt: Date.now() })
    .where(eq(sessions.id, id))
    .returning()
    .get() as SessionDbRow | undefined
  return row ? toSessionRow(row) : undefined
}

/**
 * 幂等关闭 session：仅在 ended_at IS NULL 时才设置。
 *
 * 用于 closeTaskSessions 的兜底逻辑：registry.close() 对不在 registry 中的 session 是 no-op，
 * 此时 DB 仍需设置 ended_at。条件 UPDATE 确保不会覆盖 onSessionClosed 回调已设置的 ended_at，
 * 也不会产生重复广播（WHERE 滤掉已关闭的行，returning() 返回 undefined）。
 */
export function closeSessionIfNull(db: DrizzleDb, id: string): SessionRow | undefined {
  const row = db
    .update(sessions)
    .set({ endedAt: Date.now() })
    .where(and(eq(sessions.id, id), isNull(sessions.endedAt)))
    .returning()
    .get() as SessionDbRow | undefined
  return row ? toSessionRow(row) : undefined
}

/** 废弃 session：设 ended_at（如未设）+ ended_reason='abandoned'，禁止后续 reopen */
export function abandonSession(db: DrizzleDb, id: string): SessionRow | undefined {
  const row = db
    .update(sessions)
    .set({
      endedReason: 'abandoned',
      endedAt: sql`COALESCE(${sessions.endedAt}, ${Date.now()})`,
    })
    .where(eq(sessions.id, id))
    .returning()
    .get() as SessionDbRow | undefined
  return row ? toSessionRow(row) : undefined
}

/** 更新 session 的 ended_reason */
export function updateEndedReason(db: DrizzleDb, id: string, reason: string): void {
  db.update(sessions).set({ endedReason: reason }).where(eq(sessions.id, id)).run()
}

/** 重新打开已关闭的 session（清除 ended_at + ended_reason） */
export function openSession(db: DrizzleDb, id: string): SessionRow | undefined {
  const row = db
    .update(sessions)
    .set({ endedAt: null, endedReason: null })
    .where(eq(sessions.id, id))
    .returning()
    .get() as SessionDbRow | undefined
  return row ? toSessionRow(row) : undefined
}

/** 查询未结束的 session（ended_at IS NULL），可选按 task_id 过滤 */
export function listUnfinishedSessions(db: DrizzleDb, taskId?: string): SessionRow[] {
  const conditions = [isNull(sessions.endedAt)]
  if (taskId) {
    conditions.push(eq(sessions.taskId, taskId))
  }
  const rows = db
    .select()
    .from(sessions)
    .where(and(...conditions))
    .orderBy(desc(sessions.createdAt))
    .all() as SessionDbRow[]
  return rows.map(toSessionRow)
}

/** 按 agent+task 查询未结束的 session */
export function listUnfinishedSessionsByAgentTask(
  db: DrizzleDb,
  agentId: string,
  taskId: string,
): SessionRow[] {
  const rows = db
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.agentId, agentId), eq(sessions.taskId, taskId), isNull(sessions.endedAt)),
    )
    .orderBy(desc(sessions.createdAt))
    .all() as SessionDbRow[]
  return rows.map(toSessionRow)
}

/**
 * 更新 session 的消费点（last_consumed_event_id）
 *
 * 语义：标记"这个 event 已经传给 SDK 了"。
 * 时机：consumeEvents 把事件即将传给 SDK 的那一刻（不是入队时，不是 SDK 执行完后）。
 * 崩溃恢复时从 last_consumed_event_id + 1 开始拉，不会重复投递已传给 SDK 的事件。
 */
export function updateConsumedEventId(db: DrizzleDb, id: string, eventId: number): void {
  db.update(sessions).set({ lastConsumedEventId: eventId }).where(eq(sessions.id, id)).run()
}

/**
 * 更新 session 的 workdir。
 *
 * 用于子目录 fallback 场景：clone 后子目录不存在时，把 session.workdir
 * 从含子目录的路径更新为 cloneRoot，保证 DB 中的 workdir 始终是有效路径。
 */
export function updateSessionWorkdir(db: DrizzleDb, id: string, workdir: string): void {
  db.update(sessions).set({ workdir }).where(eq(sessions.id, id)).run()
}

/**
 * 更新 session 的 runtime_session_id。
 *
 * 用于 Codex/OpenCode 等 Runtime 在 createSession 内同步持久化外部会话 ID
 * （thread.start / session.create 返回 id 后立即，早于 consumeEvents 与首次 turn），
 * 供后续 resume / 历史查询使用。
 */
export function updateRuntimeSessionId(db: DrizzleDb, id: string, runtimeSessionId: string): void {
  db.update(sessions).set({ runtimeSessionId }).where(eq(sessions.id, id)).run()
}

/** 获取 session 的消费点（新建默认 0 = 从头拉历史） */
export function getLastConsumedEventId(db: DrizzleDb, id: string): number {
  const row = db
    .select({ lastConsumedEventId: sessions.lastConsumedEventId })
    .from(sessions)
    .where(eq(sessions.id, id))
    .get() as { lastConsumedEventId: number } | undefined
  return row?.lastConsumedEventId ?? 0
}
