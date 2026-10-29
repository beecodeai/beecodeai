import { and, eq, inArray, isNull } from 'drizzle-orm'
import { numberArray } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { agents, credentials, repos, taskEvents, tasks, teams } from './db/schema.js'
import { taskRepoNotDeleted } from './task-visibility.js'

/** 任务视图里的引用对象：只给调用方需要的 id + 展示名。 */
export interface NamedRef {
  id: number
  name: string
}

/** 任务关系引用：任务用标题而不是名称。 */
export interface TaskRef {
  id: number
  title: string
}

export type TaskAgentRole = 'executor' | 'reviewer'
export type TaskAgentStatus = 'active' | 'paused'

/**
 * 任务成员的业务投影：把 agentIds / pausedAgentIds / executorAgentId /
 * reviewerAgentId 合成一份「谁在任务里、什么状态、什么职责」的视图。
 *
 * 名称从 agents 表批量解析；已删/查不到的成员不出现。角色不改变顺序：
 * 在岗按 agentIds 顺序，停用按 pausedAgentIds 顺序。
 */
export interface TaskAgentRef extends NamedRef {
  status: TaskAgentStatus
  roles: TaskAgentRole[]
}

export async function sourceTaskIdOfEvent(
  db: ServerOrm,
  sourceEventId: number | null,
): Promise<number | null> {
  if (sourceEventId === null) return null
  const [event] = await db
    .select({ taskId: taskEvents.taskId })
    .from(taskEvents)
    .where(eq(taskEvents.id, sourceEventId))
    .limit(1)
  return event ? Number(event.taskId) : null
}

export async function agentTaskViews(
  db: ServerOrm,
  task: Record<string, unknown>,
): Promise<{ agents: TaskAgentRef[]; recurringAgents: NamedRef[] }> {
  const activeIds = numberArray(task.agentIds)
  const pausedIds = numberArray(task.pausedAgentIds)
  const executorAgentId = task.executorAgentId == null ? null : Number(task.executorAgentId)
  const reviewerAgentId = task.reviewerAgentId == null ? null : Number(task.reviewerAgentId)
  const recurringIds = numberArray(task.recurringAgentIds)
  const allIds = [
    ...new Set([
      ...activeIds,
      ...pausedIds,
      ...(executorAgentId === null ? [] : [executorAgentId]),
      ...(reviewerAgentId === null ? [] : [reviewerAgentId]),
      ...recurringIds,
    ]),
  ]
  if (allIds.length === 0) return { agents: [], recurringAgents: [] }

  const rows = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(inArray(agents.id, allIds), isNull(agents.deletedAt)))
  const nameById = new Map(rows.map((row) => [Number(row.id), String(row.name)]))

  const build = (id: number, status: TaskAgentStatus): TaskAgentRef | null => {
    const name = nameById.get(Number(id))
    if (name === undefined) return null
    const roles: TaskAgentRole[] = []
    if (executorAgentId === Number(id)) roles.push('executor')
    if (reviewerAgentId === Number(id)) roles.push('reviewer')
    return { id: Number(id), name, status, roles }
  }

  const agentViews: TaskAgentRef[] = []
  for (const id of activeIds) {
    const view = build(id, 'active')
    if (view) agentViews.push(view)
  }
  for (const id of pausedIds) {
    const view = build(id, 'paused')
    if (view) agentViews.push(view)
  }
  // 角色指向的 Agent 理论上也在 agentIds/pausedAgentIds 里；数据异常时仍把职责投影出来，
  // 不让「有 executor 但视图里没人」成为静默缺口。
  const listed = new Set([...activeIds, ...pausedIds])
  const roleIds = new Set(
    [executorAgentId, reviewerAgentId].filter((id): id is number => id !== null),
  )
  for (const id of roleIds) {
    if (listed.has(id)) continue
    const view = build(id, 'active')
    if (view) agentViews.push(view)
  }

  const recurringAgents = recurringIds.flatMap((id) => {
    const name = nameById.get(Number(id))
    return name === undefined ? [] : [{ id: Number(id), name }]
  })
  return { agents: agentViews, recurringAgents }
}

/**
 * 任务声明/引用的凭证视图。只保留仍存在、团队未删除的凭证；顺序按
 * tasks.credentialIds 原顺序；不做「可用性」判断（credential use 才是权威）。
 */
export async function credentialTaskView(
  db: ServerOrm,
  credentialIds: unknown,
): Promise<NamedRef[]> {
  const ids = numberArray(credentialIds)
  if (ids.length === 0) return []
  const rows = await db
    .select({
      id: credentials.id,
      name: credentials.name,
      teamId: credentials.teamId,
      teamDeletedAt: teams.deletedAt,
    })
    .from(credentials)
    .leftJoin(teams, eq(teams.id, credentials.teamId))
    .where(and(inArray(credentials.id, ids), isNull(credentials.deletedAt)))
  const byId = new Map(rows.map((row) => [Number(row.id), row]))
  return ids.flatMap((id) => {
    const row = byId.get(Number(id))
    if (!row) return []
    if (row.teamId !== null && row.teamDeletedAt !== null) return []
    return [{ id: Number(id), name: String(row.name) }]
  })
}

/** 任务描述/评论里 @repo 的引用视图；只保留未软删的库，顺序按原数组。 */
export async function referencedRepoTaskView(
  db: ServerOrm,
  referencedRepoIds: unknown,
): Promise<NamedRef[]> {
  const ids = numberArray(referencedRepoIds)
  if (ids.length === 0) return []
  const rows = await db
    .select({ id: repos.id, name: repos.name })
    .from(repos)
    .where(and(inArray(repos.id, ids), isNull(repos.deletedAt)))
  const byId = new Map(rows.map((row) => [Number(row.id), String(row.name)]))
  return ids.flatMap((id) => {
    const name = byId.get(Number(id))
    return name === undefined ? [] : [{ id: Number(id), name }]
  })
}

/** 相关任务视图：和 childTasks 一样用 {id,title}，只列仍可见（库未删）的任务。 */
export async function relatedTaskView(db: ServerOrm, relatedIds: unknown): Promise<TaskRef[]> {
  const ids = numberArray(relatedIds)
  if (ids.length === 0) return []
  const rows = await db
    .select({ id: tasks.id, title: tasks.title })
    .from(tasks)
    .where(and(inArray(tasks.id, ids), taskRepoNotDeleted(db)))
  const byId = new Map(rows.map((row) => [Number(row.id), String(row.title)]))
  return ids.flatMap((id) => {
    const title = byId.get(Number(id))
    return title === undefined ? [] : [{ id: Number(id), title }]
  })
}
