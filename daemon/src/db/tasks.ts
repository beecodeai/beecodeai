/**
 * Tasks 数据库操作 — CRUD + 状态管理 + labels/agentIds JSON 操作
 *
 * Task ID 格式: `{repoId}_{num}`，num 在 repo 内自增。
 * labels 和 agentIds 存储为 JSON 数组字符串，读取时解析。
 */
import { and, desc, eq, isNotNull, lte, sql } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { tasks } from './schema'

export interface TaskRow {
  id: string
  num: number
  repo_id: string
  title: string
  status: 'open' | 'closed'
  labels: string[]
  agent_ids: string[]
  last_event_id: number | null
  created_at: number
  updated_at: number
  closed_at: number | null
  is_recurring: boolean
  recurrence_rule: string | null
  dtstart: number | null
  last_triggered_at: number | null
  recurring_agent_ids: string[]
  next_run_at: number | null
  /** 当前阶段 slug；null 表示未设置阶段 */
  stage: string | null
}

/** drizzle 查询结果行类型 */
type TaskDbRow = {
  id: string
  num: number
  repoId: string
  title: string
  status: string
  labels: string
  agentIds: string
  lastEventId: number | null
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring: number
  recurrenceRule: string | null
  dtstart: number | null
  lastTriggeredAt: number | null
  recurringAgentIds: string
  nextRunAt: number | null
  stage: string | null
}

/** 安全解析 JSON 数组字符串 */
function parseJsonArray(raw: string): string[] {
  try {
    return JSON.parse(raw)
  } catch {
    return []
  }
}

/** 将 drizzle 查询结果映射为 TaskRow（snake_case + 解析 JSON） */
function toTaskRow(row: TaskDbRow): TaskRow {
  return {
    id: row.id,
    num: row.num,
    repo_id: row.repoId,
    title: row.title,
    status: row.status as 'open' | 'closed',
    labels: parseJsonArray(row.labels),
    agent_ids: parseJsonArray(row.agentIds),
    last_event_id: row.lastEventId ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    closed_at: row.closedAt,
    is_recurring: row.isRecurring === 1,
    recurrence_rule: row.recurrenceRule ?? null,
    dtstart: row.dtstart ?? null,
    last_triggered_at: row.lastTriggeredAt ?? null,
    recurring_agent_ids: parseJsonArray(row.recurringAgentIds),
    next_run_at: row.nextRunAt ?? null,
    stage: row.stage ?? null,
  }
}

export interface TaskFilters {
  repoId?: string
  status?: string
  isRecurring?: boolean
  stage?: string
}

export function listTasks(db: DrizzleDb, filters?: TaskFilters): TaskRow[] {
  const conditions = []
  if (filters?.repoId) {
    conditions.push(eq(tasks.repoId, filters.repoId))
  }
  if (filters?.status) {
    conditions.push(eq(tasks.status, filters.status))
  }
  if (filters?.isRecurring !== undefined) {
    conditions.push(eq(tasks.isRecurring, filters.isRecurring ? 1 : 0))
  }
  if (filters?.stage !== undefined) {
    conditions.push(eq(tasks.stage, filters.stage))
  }

  const query =
    conditions.length > 0
      ? db
          .select()
          .from(tasks)
          .where(and(...conditions))
      : db.select().from(tasks)

  const rows = query.orderBy(desc(tasks.createdAt)).all() as TaskDbRow[]
  return rows.map(toTaskRow)
}

export function getTask(db: DrizzleDb, id: string): TaskRow | undefined {
  const row = db.select().from(tasks).where(eq(tasks.id, id)).get() as TaskDbRow | undefined
  return row ? toTaskRow(row) : undefined
}

interface CreateTaskData {
  repo_id: string
  title: string
  labels?: string[]
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  recurring_agent_ids?: string[]
  next_run_at?: number | null
}

/**
 * 创建 Task，自动生成 id = `{repoId}_{num}`，num = MAX(num)+1。
 */
export function createTask(db: DrizzleDb, data: CreateTaskData): TaskRow {
  const now = Date.now()

  const maxNumRow = db
    .select({
      maxNum: sql<number>`COALESCE(MAX(${tasks.num}), 0)`,
    })
    .from(tasks)
    .where(eq(tasks.repoId, data.repo_id))
    .get() as { maxNum: number } | undefined

  const num = (maxNumRow?.maxNum ?? 0) + 1
  const id = `${data.repo_id}_${num}`

  db.insert(tasks)
    .values({
      id,
      num,
      repoId: data.repo_id,
      title: data.title,
      status: 'open',
      labels: JSON.stringify(data.labels ?? []),
      agentIds: '[]',
      lastEventId: null,
      createdAt: now,
      updatedAt: now,
      isRecurring: data.is_recurring ? 1 : 0,
      recurrenceRule: data.recurrence_rule ?? null,
      dtstart: data.dtstart ?? null,
      lastTriggeredAt: null,
      recurringAgentIds: JSON.stringify(data.recurring_agent_ids ?? []),
      nextRunAt: data.next_run_at ?? null,
      stage: null,
    })
    .run()

  return getTask(db, id)!
}

interface UpdateTaskData {
  title?: string
  labels?: string[]
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: string[]
  nextRunAt?: number | null
}

export function updateTask(db: DrizzleDb, id: string, data: UpdateTaskData): TaskRow | undefined {
  const existing = getTask(db, id)
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.title !== undefined) sets.title = data.title
  if (data.labels !== undefined) sets.labels = JSON.stringify(data.labels)
  if (data.isRecurring !== undefined) sets.isRecurring = data.isRecurring ? 1 : 0
  if (data.recurrenceRule !== undefined) sets.recurrenceRule = data.recurrenceRule
  if (data.dtstart !== undefined) sets.dtstart = data.dtstart
  if (data.recurringAgentIds !== undefined)
    sets.recurringAgentIds = JSON.stringify(data.recurringAgentIds)
  if (data.nextRunAt !== undefined) sets.nextRunAt = data.nextRunAt

  db.update(tasks).set(sets).where(eq(tasks.id, id)).run()
  return getTask(db, id)
}

export function closeTask(db: DrizzleDb, id: string): TaskRow | undefined {
  const existing = getTask(db, id)
  if (!existing) return undefined

  const now = Date.now()
  db.update(tasks)
    .set({
      status: 'closed',
      closedAt: now,
      updatedAt: now,
    })
    .where(eq(tasks.id, id))
    .run()
  return getTask(db, id)
}

export function reopenTask(db: DrizzleDb, id: string): TaskRow | undefined {
  const existing = getTask(db, id)
  if (!existing) return undefined

  const now = Date.now()
  db.update(tasks)
    .set({
      status: 'open',
      closedAt: null,
      updatedAt: now,
    })
    .where(eq(tasks.id, id))
    .run()
  return getTask(db, id)
}

export function addTaskLabel(db: DrizzleDb, id: string, label: string): TaskRow | undefined {
  const existing = getTask(db, id)
  if (!existing) return undefined

  const labels = existing.labels
  if (labels.includes(label)) return existing

  labels.push(label)
  const now = Date.now()
  db.update(tasks)
    .set({
      labels: JSON.stringify(labels),
      updatedAt: now,
    })
    .where(eq(tasks.id, id))
    .run()
  return getTask(db, id)
}

export function removeTaskLabel(db: DrizzleDb, id: string, label: string): TaskRow | undefined {
  const existing = getTask(db, id)
  if (!existing) return undefined

  const labels = existing.labels.filter((l) => l !== label)
  if (labels.length === existing.labels.length) return existing

  const now = Date.now()
  db.update(tasks)
    .set({
      labels: JSON.stringify(labels),
      updatedAt: now,
    })
    .where(eq(tasks.id, id))
    .run()
  return getTask(db, id)
}

/**
 * 查询需要触发的重复任务：is_recurring + open + 有 recurrence_rule + next_run_at <= now。
 *
 * 用于调度器 tick，按 next_run_at 索引扫描（性能优化）。
 */
export function listDueRecurringTasks(db: DrizzleDb, now: number): TaskRow[] {
  const rows = db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.isRecurring, 1),
        eq(tasks.status, 'open'),
        isNotNull(tasks.recurrenceRule),
        lte(tasks.nextRunAt, now),
      ),
    )
    .all() as TaskDbRow[]
  return rows.map(toTaskRow)
}

/**
 * 直接更新 next_run_at 字段（调度器兜底用：triggerRecurringTask 失败时调用，
 * 避免 next_run_at 一直是过去时间导致死循环）。
 */
export function updateTaskNextRunAt(db: DrizzleDb, taskId: string, nextRunAt: number | null): void {
  db.update(tasks)
    .set({
      nextRunAt,
      updatedAt: Date.now(),
    })
    .where(eq(tasks.id, taskId))
    .run()
}
