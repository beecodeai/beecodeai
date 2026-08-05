/**
 * Tasks 数据库操作 — CRUD + 状态管理 + agentIds JSON 操作
 *
 * Task ID 格式: `{repoId}_{num}`，num 在 repo 内自增。
 * agentIds 存储为 JSON 数组字符串，读取时解析。
 */
import { and, desc, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { getEffectiveWorkflowStage, type WorkflowStage } from '../services/task-workflow'
import { extractMentionedCredentialIds, extractMentionedRepoIds } from '../utils/markdown-mentions'
import type { DrizzleDb } from './database'
import { tasks } from './schema'
import { parseJsonArray } from './utils'

export interface TaskRow {
  id: string
  num: number
  repo_id: string
  title: string
  description: string
  status: 'open' | 'closed'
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
  /** 固定 Workflow 的有效阶段（服务端已解析 null 默认值） */
  workflow_stage: WorkflowStage
  /** 暂停的 agent ID 列表。与 agent_ids 互斥 */
  paused_agent_ids: string[]
  /** 当前执行职责持有人；null 仅表示 Task 没有成员 */
  executor_agent_id: string | null
  /** 当前审查职责持有人；null 仅表示 Task 没有成员 */
  reviewer_agent_id: string | null
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credential_ids: string[]
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referenced_repo_ids: string[]
  auto_follow_up_enabled: boolean
  auto_follow_up_last_activity_at: number | null
}

/** drizzle 查询结果行类型 */
type TaskDbRow = {
  id: string
  num: number
  repoId: string
  title: string
  description: string
  status: string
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
  workflowStage: string | null
  pausedAgentIds: string
  executorAgentId: string | null
  reviewerAgentId: string | null
  credentialIds: string
  referencedRepoIds: string
  autoFollowUpEnabled: number
  autoFollowUpLastActivityAt: number | null
}

/** 将 drizzle 查询结果映射为 TaskRow（snake_case + 解析 JSON） */
function toTaskRow(row: TaskDbRow): TaskRow {
  return {
    id: row.id,
    num: row.num,
    repo_id: row.repoId,
    title: row.title,
    description: row.description,
    status: row.status as 'open' | 'closed',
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
    workflow_stage: getEffectiveWorkflowStage({
      workflow_stage: row.workflowStage ?? null,
      is_recurring: row.isRecurring === 1,
    }),
    paused_agent_ids: parseJsonArray(row.pausedAgentIds),
    executor_agent_id: row.executorAgentId ?? null,
    reviewer_agent_id: row.reviewerAgentId ?? null,
    credential_ids: parseJsonArray(row.credentialIds),
    referenced_repo_ids: parseJsonArray(row.referencedRepoIds),
    auto_follow_up_enabled: row.autoFollowUpEnabled === 1,
    auto_follow_up_last_activity_at: row.autoFollowUpLastActivityAt ?? null,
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
  description?: string
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  recurring_agent_ids?: string[]
  next_run_at?: number | null
  credential_ids?: string[]
  referenced_repo_ids?: string[]
}

/**
 * 创建 Task，自动生成 id = `{repoId}_{num}`，num = MAX(num)+1。
 *
 * 整个 SELECT MAX(num)+1 → INSERT 包裹在 transaction 中防止并发竞态。
 * 当从已有事务内调用时，drizzle-orm 转为 savepoint，安全兼容。
 * (repo_id, num) 上的 UNIQUE 索引提供数据库层面的兜底保护。
 */
export function createTask(db: DrizzleDb, data: CreateTaskData): TaskRow {
  const now = Date.now()

  // 从 description 解析资源 mention 作为默认投影。
  // 显式传值覆盖默认（用于复制语义等需要精确控制的场景），
  // 未传值时自动解析确保 task-copy / task-recurring 等路径不丢失投影。
  const desc = data.description
  const credentialIds = data.credential_ids ?? (desc ? extractMentionedCredentialIds(desc) : [])
  const referencedRepoIds = data.referenced_repo_ids ?? (desc ? extractMentionedRepoIds(desc) : [])

  return db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb

    const maxNumRow = txa
      .select({
        maxNum: sql<number>`COALESCE(MAX(${tasks.num}), 0)`,
      })
      .from(tasks)
      .where(eq(tasks.repoId, data.repo_id))
      .get() as { maxNum: number } | undefined

    const num = (maxNumRow?.maxNum ?? 0) + 1
    const id = `${data.repo_id}_${num}`

    txa
      .insert(tasks)
      .values({
        id,
        num,
        repoId: data.repo_id,
        title: data.title,
        description: data.description ?? '',
        status: 'open',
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
        workflowStage: null,
        pausedAgentIds: '[]',
        executorAgentId: null,
        reviewerAgentId: null,
        credentialIds: JSON.stringify(credentialIds),
        referencedRepoIds: JSON.stringify(referencedRepoIds),
        autoFollowUpEnabled: 0,
        autoFollowUpLastActivityAt: null,
      })
      .run()

    return getTask(txa, id)!
  })
}

interface UpdateTaskData {
  title?: string
  description?: string
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: string[]
  nextRunAt?: number | null
  credentialIds?: string[]
  referencedRepoIds?: string[]
}

export function updateTask(db: DrizzleDb, id: string, data: UpdateTaskData): TaskRow | undefined {
  const existing = getTask(db, id)
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.title !== undefined) sets.title = data.title
  if (data.description !== undefined) sets.description = data.description
  if (data.isRecurring !== undefined) sets.isRecurring = data.isRecurring ? 1 : 0
  if (data.recurrenceRule !== undefined) sets.recurrenceRule = data.recurrenceRule
  if (data.dtstart !== undefined) sets.dtstart = data.dtstart
  if (data.recurringAgentIds !== undefined)
    sets.recurringAgentIds = JSON.stringify(data.recurringAgentIds)
  if (data.nextRunAt !== undefined) sets.nextRunAt = data.nextRunAt
  if (data.credentialIds !== undefined) sets.credentialIds = JSON.stringify(data.credentialIds)
  if (data.referencedRepoIds !== undefined)
    sets.referencedRepoIds = JSON.stringify(data.referencedRepoIds)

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
 * 查询已过期的已关闭任务：status='closed' 且 closed_at <= cutoff。
 *
 * 用于 TTL 清理器扫描待删除的 task 数据目录。reopen 的任务 status='open' 且
 * closed_at=null，天然被 status 过滤排除。
 */
export function listExpiredClosedTasks(db: DrizzleDb, cutoff: number): TaskRow[] {
  const rows = db
    .select()
    .from(tasks)
    .where(and(eq(tasks.status, 'closed'), isNotNull(tasks.closedAt), lte(tasks.closedAt, cutoff)))
    .all() as TaskDbRow[]
  return rows.map(toTaskRow)
}

/** 资源页仅需过期 Task ID，避免读取并反序列化完整 Task 行。 */
export function listExpiredClosedTaskIds(db: DrizzleDb, cutoff: number): string[] {
  return db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.status, 'closed'), isNotNull(tasks.closedAt), lte(tasks.closedAt, cutoff)))
    .all()
    .map((row) => row.id)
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

export function isTaskAutoFollowUpObservable(task: TaskRow): boolean {
  return (
    task.status === 'open' &&
    task.stage !== 'done' &&
    task.executor_agent_id !== null &&
    task.agent_ids.includes(task.executor_agent_id)
  )
}

/** Update the persisted auto follow-up switch without creating a task event. */
export function updateTaskAutoFollowUp(
  db: DrizzleDb,
  taskId: string,
  enabled: boolean,
  now: number,
): TaskRow | undefined {
  const task = getTask(db, taskId)
  if (!task) return undefined
  db.update(tasks)
    .set({
      autoFollowUpEnabled: enabled ? 1 : 0,
      autoFollowUpLastActivityAt: enabled && isTaskAutoFollowUpObservable(task) ? now : null,
      updatedAt: now,
    })
    .where(eq(tasks.id, taskId))
    .run()
  return getTask(db, taskId)
}

export function updateTaskAutoFollowUpActivityAt(
  db: DrizzleDb,
  taskId: string,
  activityAt: number | null,
): void {
  db.update(tasks).set({ autoFollowUpLastActivityAt: activityAt }).where(eq(tasks.id, taskId)).run()
}

/** Due tasks plus enabled tasks whose timer needs recovery/re-arming. */
export function listAutoFollowUpCandidates(db: DrizzleDb, cutoff: number): TaskRow[] {
  const rows = db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.autoFollowUpEnabled, 1),
        or(isNull(tasks.autoFollowUpLastActivityAt), lte(tasks.autoFollowUpLastActivityAt, cutoff)),
      ),
    )
    .all() as TaskDbRow[]
  return rows.map(toTaskRow)
}
