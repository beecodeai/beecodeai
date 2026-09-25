/**
 * 存量任务协作字段一次性回填（任务 43648）。
 *
 * 背景：S1 迁移 0041 新增 tasks.createdByUserId / ownerUserId 与
 * taskUserStates.watching / pinnedAt，但未回填存量行。线上 S1 实例 2401 个任务
 * 两列全 NULL、watching 0 行 →「我的任务」（创建 ∪ 负责 ∪ 关注）恒为空。
 *
 * 规则（Boss 207135）：
 * - 创建人：从最早的 task_created 事件作者推导；human 取本人，agent 取其 Computer owner；
 *   否则单活跃用户实例归该唯一用户；仍无法归因则留空并报告。
 * - 负责人：单活跃用户实例把空的负责人置为该用户（Boss：「都只有一个用户」）。
 * - 关注：为刚归因的创建人 / 新负责人 upsert watching=true，保留既有 lastReadEventId 等列。
 * - 置顶：tasks.isPinned=true（旧全局语义）按创建人回填 per-user pinnedAt，取 tasks.updatedAt。
 *
 * 只填 NULL、可重复执行（幂等）；默认 dry-run，--apply 才写。
 * 放在 src/ 是为了进生产镜像（scripts/ 不参与 server 构建），由 deploy.sh 升级流程调用。
 */

import { fileURLToPath } from 'node:url'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { openDatabase, type ServerOrm } from './db/database.js'
import { agents, computers, taskEvents, tasks, taskUserStates, users } from './db/schema.js'

export interface BackfillTaskRow {
  id: number
  createdByUserId: number | null
  ownerUserId: number | null
  isPinned: boolean
  updatedAt: number
}

export interface BackfillCreatedEvent {
  taskId: number
  authorType: string
  authorId: number | null
}

export interface BackfillExistingState {
  taskId: number
  userId: number
  watching: boolean
  pinnedAt: number | null
}

export interface TaskBackfillState {
  activeUserIds: number[]
  tasks: BackfillTaskRow[]
  firstCreatedEvents: BackfillCreatedEvent[]
  agentOwnerUserIdById: Map<number, number>
  existingStates: BackfillExistingState[]
}

export type BackfillSource = 'human' | 'agent' | 'single-user' | 'existing' | 'unresolved'

export interface BackfillTaskChange {
  taskId: number
  /** 需要写入的 createdByUserId；null=不改 */
  createdByUserId: number | null
  /** 需要写入的 ownerUserId；null=不改 */
  ownerUserId: number | null
  source: BackfillSource
}

export interface BackfillStateWrite {
  taskId: number
  userId: number
  /** true=确保 watching=true */
  watch: boolean
  /** 非 null=确保 pinnedAt 已设置（已有则不覆盖） */
  pinnedAt: number | null
}

export interface TaskBackfillSummary {
  tasks: number
  changes: number
  createdBySet: number
  ownerSet: number
  watchRows: number
  pinnedRows: number
  unresolved: number
  bySource: Record<string, number>
}

export interface TaskBackfillPlan {
  changes: BackfillTaskChange[]
  stateWrites: BackfillStateWrite[]
  unresolvedTaskIds: number[]
  summary: TaskBackfillSummary
}

/** 纯计划函数：不触库、不写库；输入当前状态，输出确定性回填计划。 */
export function planTaskCollaborationBackfill(state: TaskBackfillState): TaskBackfillPlan {
  const singleUser = state.activeUserIds.length === 1 ? state.activeUserIds[0] : undefined
  const eventByTask = new Map<number, BackfillCreatedEvent>()
  for (const event of state.firstCreatedEvents) {
    if (!eventByTask.has(event.taskId)) eventByTask.set(event.taskId, event)
  }
  const existing = new Map<string, BackfillExistingState>()
  for (const row of state.existingStates) existing.set(`${row.taskId}:${row.userId}`, row)

  const changes: BackfillTaskChange[] = []
  const stateWriteMap = new Map<string, BackfillStateWrite>()
  const unresolvedTaskIds: number[] = []
  const bySource: Record<string, number> = {}

  const ensureWrite = (taskId: number, userId: number): BackfillStateWrite => {
    const key = `${taskId}:${userId}`
    const found = stateWriteMap.get(key)
    if (found) return found
    const created: BackfillStateWrite = { taskId, userId, watch: false, pinnedAt: null }
    stateWriteMap.set(key, created)
    return created
  }

  for (const task of state.tasks) {
    let resolvedCreator = task.createdByUserId
    let source: BackfillSource = task.createdByUserId !== null ? 'existing' : 'unresolved'
    if (resolvedCreator === null) {
      const event = eventByTask.get(task.id)
      if (event?.authorType === 'human' && event.authorId !== null) {
        resolvedCreator = event.authorId
        source = 'human'
      } else if (event?.authorType === 'agent' && event.authorId !== null) {
        const owner = state.agentOwnerUserIdById.get(event.authorId)
        if (owner !== undefined) {
          resolvedCreator = owner
          source = 'agent'
        }
      }
      if (resolvedCreator === null && singleUser !== undefined) {
        resolvedCreator = singleUser
        source = 'single-user'
      }
    }

    const setCreator = task.createdByUserId === null && resolvedCreator !== null
    const setOwner = task.ownerUserId === null && singleUser !== undefined ? singleUser : null

    if (setCreator || setOwner !== null) {
      changes.push({
        taskId: task.id,
        createdByUserId: setCreator ? resolvedCreator : null,
        ownerUserId: setOwner,
        source,
      })
    }
    if (task.createdByUserId === null && resolvedCreator === null) unresolvedTaskIds.push(task.id)
    if (task.createdByUserId === null) bySource[source] = (bySource[source] ?? 0) + 1

    // 关注：刚归因的创建人 + 新负责人（已 watching 的不重复写）
    const watchUsers = new Set<number>()
    if (setCreator && resolvedCreator !== null) watchUsers.add(resolvedCreator)
    if (setOwner !== null) watchUsers.add(setOwner)
    for (const userId of watchUsers) {
      if (existing.get(`${task.id}:${userId}`)?.watching === true) continue
      ensureWrite(task.id, userId).watch = true
    }

    // 置顶：旧全局 isPinned 按归因后的创建人回填
    if (task.isPinned && resolvedCreator !== null) {
      const current = existing.get(`${task.id}:${resolvedCreator}`)
      if ((current?.pinnedAt ?? null) === null)
        ensureWrite(task.id, resolvedCreator).pinnedAt = task.updatedAt
    }
  }

  const stateWrites = [...stateWriteMap.values()].filter(
    (write) => write.watch || write.pinnedAt !== null,
  )
  const summary: TaskBackfillSummary = {
    tasks: state.tasks.length,
    changes: changes.length,
    createdBySet: changes.filter((change) => change.createdByUserId !== null).length,
    ownerSet: changes.filter((change) => change.ownerUserId !== null).length,
    watchRows: stateWrites.filter(
      (write) => write.watch && existing.get(`${write.taskId}:${write.userId}`)?.watching !== true,
    ).length,
    pinnedRows: stateWrites.filter(
      (write) =>
        write.pinnedAt !== null &&
        (existing.get(`${write.taskId}:${write.userId}`)?.pinnedAt ?? null) === null,
    ).length,
    unresolved: unresolvedTaskIds.length,
    bySource,
  }
  return { changes, stateWrites, unresolvedTaskIds, summary }
}

/** 读取回填所需的最小状态（不做任何写）。 */
export async function loadTaskBackfillState(orm: ServerOrm): Promise<TaskBackfillState> {
  const activeUsers = await orm
    .select({ id: users.id })
    .from(users)
    .where(eq(users.status, 'active'))
  const taskRows = await orm
    .select({
      id: tasks.id,
      createdByUserId: tasks.createdByUserId,
      ownerUserId: tasks.ownerUserId,
      isPinned: tasks.isPinned,
      updatedAt: tasks.updatedAt,
    })
    .from(tasks)
  const eventRows = await orm
    .select({
      taskId: taskEvents.taskId,
      authorType: taskEvents.authorType,
      authorId: taskEvents.authorId,
    })
    .from(taskEvents)
    .where(eq(taskEvents.type, 'task_created'))
    .orderBy(asc(taskEvents.taskId), asc(taskEvents.id))
  const agentRows = await orm.select({ id: agents.id, computerId: agents.computerId }).from(agents)
  const computerRows = await orm
    .select({ id: computers.id, ownerUserId: computers.ownerUserId })
    .from(computers)
  const stateRows = await orm
    .select({
      taskId: taskUserStates.taskId,
      userId: taskUserStates.userId,
      watching: taskUserStates.watching,
      pinnedAt: taskUserStates.pinnedAt,
    })
    .from(taskUserStates)

  const computerOwner = new Map<number, number>()
  for (const row of computerRows) computerOwner.set(Number(row.id), Number(row.ownerUserId))
  const agentOwnerUserIdById = new Map<number, number>()
  for (const agent of agentRows) {
    const owner = computerOwner.get(Number(agent.computerId))
    if (owner !== undefined) agentOwnerUserIdById.set(Number(agent.id), owner)
  }

  return {
    activeUserIds: activeUsers.map((row) => Number(row.id)),
    tasks: taskRows.map((row) => ({
      id: Number(row.id),
      createdByUserId: row.createdByUserId === null ? null : Number(row.createdByUserId),
      ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
      isPinned: row.isPinned,
      updatedAt: Number(row.updatedAt),
    })),
    firstCreatedEvents: eventRows.map((row) => ({
      taskId: Number(row.taskId),
      authorType: String(row.authorType),
      authorId: row.authorId === null ? null : Number(row.authorId),
    })),
    agentOwnerUserIdById,
    existingStates: stateRows.map((row) => ({
      taskId: Number(row.taskId),
      userId: Number(row.userId),
      watching: row.watching,
      pinnedAt: row.pinnedAt === null ? null : Number(row.pinnedAt),
    })),
  }
}

/** 按有界批次提交短事务；只填 NULL，可重复执行。 */
export async function applyTaskCollaborationBackfill(
  orm: ServerOrm,
  plan: TaskBackfillPlan,
  at: number,
  batchSize = 500,
): Promise<void> {
  const changeByTask = new Map(plan.changes.map((change) => [change.taskId, change]))
  const writesByTask = new Map<number, BackfillStateWrite[]>()
  for (const write of plan.stateWrites) {
    const list = writesByTask.get(write.taskId) ?? []
    list.push(write)
    writesByTask.set(write.taskId, list)
  }
  const taskIds = [...new Set([...changeByTask.keys(), ...writesByTask.keys()])]
  for (let index = 0; index < taskIds.length; index += batchSize) {
    const batch = taskIds.slice(index, index + batchSize)
    await orm.transaction(async (tx) => {
      for (const taskId of batch) {
        const change = changeByTask.get(taskId)
        if (change && change.createdByUserId !== null)
          await tx
            .update(tasks)
            .set({ createdByUserId: change.createdByUserId })
            .where(and(eq(tasks.id, taskId), isNull(tasks.createdByUserId)))
        if (change && change.ownerUserId !== null)
          await tx
            .update(tasks)
            .set({ ownerUserId: change.ownerUserId })
            .where(and(eq(tasks.id, taskId), isNull(tasks.ownerUserId)))
        for (const write of writesByTask.get(taskId) ?? []) {
          await tx
            .insert(taskUserStates)
            .values({
              userId: write.userId,
              taskId,
              watching: write.watch,
              pinnedAt: write.pinnedAt,
              updatedAt: at,
            })
            .onConflictDoUpdate({
              target: [taskUserStates.userId, taskUserStates.taskId],
              set: {
                ...(write.watch ? { watching: true } : {}),
                ...(write.pinnedAt !== null
                  ? { pinnedAt: sql`COALESCE(${taskUserStates.pinnedAt}, ${write.pinnedAt})` }
                  : {}),
                updatedAt: at,
              },
            })
        }
      }
    })
  }
}

export function formatTaskBackfillReport(plan: TaskBackfillPlan, apply: boolean): string {
  const s = plan.summary
  const lines: string[] = []
  lines.push(`backfill-task-collaboration ${apply ? 'APPLY' : 'DRY-RUN'}`)
  lines.push(
    `tasks=${s.tasks} changes=${s.changes} createdBySet=${s.createdBySet} ownerSet=${s.ownerSet} watchRows=${s.watchRows} pinnedRows=${s.pinnedRows} unresolved=${s.unresolved}`,
  )
  lines.push(
    `bySource: ${Object.entries(s.bySource)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join(' ')}`,
  )
  if (plan.unresolvedTaskIds.length > 0) {
    const preview = plan.unresolvedTaskIds.slice(0, 20).join(',')
    lines.push(`unresolvedTaskIds(first 20): ${preview}`)
  }
  if (!apply) lines.push('(dry-run：未写入；加 --apply 执行)')
  return lines.join('\n')
}

export async function runBackfillTaskCollaboration(options: {
  orm: ServerOrm
  apply: boolean
  at?: number
  write?: (value: string) => void
}): Promise<TaskBackfillPlan> {
  const write = options.write ?? ((value: string) => process.stdout.write(`${value}\n`))
  const state = await loadTaskBackfillState(options.orm)
  const plan = planTaskCollaborationBackfill(state)
  write(formatTaskBackfillReport(plan, options.apply))
  if (options.apply)
    await applyTaskCollaborationBackfill(options.orm, plan, options.at ?? Date.now())
  return plan
}

async function main(): Promise<void> {
  const apply = process.argv.slice(2).includes('--apply')
  const database = await openDatabase()
  try {
    await runBackfillTaskCollaboration({ orm: database.orm, apply })
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
