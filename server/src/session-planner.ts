import { and, desc, eq, isNull, notInArray, or } from 'drizzle-orm'
import { type CommittedChangeSet, recordSessionChange } from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, sessions, tasks } from './db/schema.js'
import type { LockedTask, TaskTransaction } from './task-events.js'

export type EndReason = 'task_lifecycle' | 'agent_paused' | 'close' | 'abandon' | 'computer_deleted'
export interface SessionEffect {
  sessionId: number
  taskId: number
  agentId: number
  computerId: number
}
export interface SessionPlan {
  ensure: SessionEffect[]
  stop: Array<SessionEffect & { reason: EndReason }>
}

export async function planSessionTarget(
  db: ServerOrm | TaskTransaction,
  taskId: number,
  at: number,
  options: { endReason?: EndReason; forceNewSessionAgents?: number[] } = {},
  changes?: CommittedChangeSet,
): Promise<SessionPlan> {
  if (changes)
    return planSessionTargetInTransaction(db as TaskTransaction, taskId, at, options, changes)
  // 自开事务的入口要自己满足 planner 的前置条件：先锁任务行，再把行传下去。
  // 45720 把 planner 改成普通读后，这个入口没有锁，并发规划会撞 idx_sessions_active_task_agent。
  return (db as ServerOrm).transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
    if (!task) throw new Error('TaskNotFound')
    return planSessionTargetInTransaction(tx, taskId, at, options, undefined, task)
  })
}

/**
 * 事务内的会话规划。
 *
 * 前置条件：**调用方必须已在同一事务锁住该任务行**（`lockTaskRows` / `requiredTask`）。两个运行时
 * 调用方都满足：`recordTaskEvent` 经 `lockTaskRows`、`contextReset` 自己锁任务。这里再锁一次
 * 不会增加跨事务保证，只增加等待面，所以改成普通读。
 *
 * `lockedTask`：调用方已经把同一事务里锁过、且仍是当前值的任务行传进来时，跳过这次普通读。
 * 只在确认行从加锁后没有被别的写改过时传；不传就保持一次读。
 */
export async function planSessionTargetInTransaction(
  tx: TaskTransaction,
  taskId: number,
  at: number,
  options: { endReason?: EndReason; forceNewSessionAgents?: number[] } = {},
  changes?: CommittedChangeSet,
  lockedTask?: LockedTask,
): Promise<SessionPlan> {
  const task = lockedTask ?? (await tx.select().from(tasks).where(eq(tasks.id, taskId)))[0]
  if (!task) throw new Error('TaskNotFound')

  const ensure: SessionEffect[] = []
  const stop: Array<SessionEffect & { reason: EndReason }> = []
  const activeIds = task.status === 'open' ? task.agentIds : []
  const active = await tx
    .select()
    .from(sessions)
    .where(and(eq(sessions.taskId, taskId), eq(sessions.desiredState, 'active')))

  for (const row of active) {
    if (activeIds.includes(row.agentId)) continue
    const reason =
      options.endReason ?? (task.status === 'closed' ? 'task_lifecycle' : 'agent_paused')
    const [ended] = await tx
      .update(sessions)
      .set({
        desiredState: 'ended',
        desiredReason: reason,
        desiredEndedAt: at,
        updatedAt: at,
      })
      .where(and(eq(sessions.id, row.id), eq(sessions.desiredState, 'active')))
      .returning()
    if (ended) {
      if (changes) recordSessionChange(changes, 'updated', ended)
      stop.push({ ...normalize(ended), reason })
    }
  }

  for (const agentId of activeIds) {
    const existing = active.find((row) => row.agentId === agentId)
    if (existing) {
      ensure.push(normalize(existing))
      continue
    }
    // 上下文重置路径：该 agent 必须新建，绝不复用其它 ended 会话（否则会 resume 旧会话、重置失效）。
    const forceNew = options.forceNewSessionAgents?.includes(agentId) === true
    let reusable: typeof sessions.$inferSelect | undefined
    if (!forceNew) {
      ;[reusable] = await tx
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.taskId, taskId),
            eq(sessions.agentId, agentId),
            eq(sessions.desiredState, 'ended'),
            or(
              isNull(sessions.desiredReason),
              notInArray(sessions.desiredReason, ['abandon', 'computer_deleted']),
            ),
          ),
        )
        .orderBy(desc(sessions.createdAt), desc(sessions.id))
        .limit(1)
    }
    if (reusable) {
      const [reactivated] = await tx
        .update(sessions)
        .set({
          desiredState: 'active',
          desiredReason: null,
          desiredEndedAt: null,
          updatedAt: at,
        })
        .where(and(eq(sessions.id, reusable.id), eq(sessions.desiredState, 'ended')))
        .returning()
      if (!reactivated) throw new Error('SessionReactivateFailed')
      if (changes) recordSessionChange(changes, 'updated', reactivated)
      ensure.push(normalize(reactivated))
      continue
    }
    const [agent] = await tx
      .select({ computerId: agents.computerId, ownerUserId: computers.ownerUserId })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    if (!agent) throw new Error('AgentNotFound')
    const [created] = await tx
      .insert(sessions)
      .values({
        taskId,
        agentId,
        computerId: agent.computerId,
        // 事件归属：任务有会话后禁止换团队/换库，电脑 owner 也不会变；库换团队时
        // repo/update 会在同一事务里同步本行的 teamId（见 repo-routes），所以这里只写一次。
        teamId: Number(task.teamId),
        ownerUserId: Number(agent.ownerUserId),
        repoId: Number(task.repoId),
        desiredState: 'active',
        createdAt: at,
        updatedAt: at,
      })
      .returning()
    if (!created) throw new Error('SessionInsertFailed')
    if (changes) recordSessionChange(changes, 'created', created)
    ensure.push(normalize(created))
  }
  return { ensure, stop }
}

function normalize(v: typeof sessions.$inferSelect): SessionEffect {
  return {
    sessionId: v.id,
    taskId: v.taskId,
    agentId: v.agentId,
    computerId: v.computerId,
  }
}

/**
 * 关闭满工作目录清理窗口后重开：旧会话不再复用。
 *
 * 判定口径与 Daemon 清理候选一致：任务 closed、closedAt 非空、清理开关开启（TTL > 0）。
 * TTL <= 0 表示禁用清理，工作目录不会删，也就不重置。
 */
export function shouldResetSessionsOnReopen(
  task: { status: string; closedAt: number | null },
  at: number,
  ttlSeconds: number,
): boolean {
  if (task.status !== 'closed' || task.closedAt === null || ttlSeconds <= 0) return false
  return at - Number(task.closedAt) >= ttlSeconds * 1000
}
