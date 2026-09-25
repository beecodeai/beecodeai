import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { agents, computers, repos, taskUserStates, users } from './db/schema.js'
import { RpcError } from './rpc.js'
import type { TaskTransaction } from './task-events.js'

/**
 * 任务协作（S1）共享判定与状态写入。
 * 单一实现：候选人过滤、@ 水位、per-user 状态 upsert 都从这里走。
 */

/** 返回 userIds 中真实存在且 active 的用户，保持输入顺序。 */
export async function activeUserIdsInOrder(
  db: TaskTransaction,
  userIds: number[],
): Promise<number[]> {
  const unique = [...new Set(userIds)]
  if (unique.length === 0) return []
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, unique), eq(users.status, 'active')))
  const active = new Set(rows.map((row) => Number(row.id)))
  return unique.filter((id) => active.has(id))
}

/**
 * 可 @ / 可设为成员的智能体 = 本任务已有 ∪ 代码库的智能体 ∪ actor 自己拥有的。
 * 违规抛 AgentNotAvailable(409)；只读校验，不改数据。
 */
export async function assertAllowedTaskAgentIds(
  db: TaskTransaction,
  params: { actorUserId: number | null; repoId: number; memberIds: number[]; agentIds: number[] },
): Promise<void> {
  const requested = [...new Set(params.agentIds)]
  if (requested.length === 0) return
  const allowed = new Set<number>(params.memberIds.map((id) => Number(id)))
  const [repo] = await db
    .select({ agentIds: repos.agentIds })
    .from(repos)
    .where(eq(repos.id, params.repoId))
    .limit(1)
  for (const id of repo?.agentIds ?? []) allowed.add(Number(id))
  if (params.actorUserId !== null) {
    const owned = await db
      .select({ id: agents.id })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .where(and(eq(computers.ownerUserId, params.actorUserId), isNull(agents.deletedAt)))
    for (const row of owned) allowed.add(Number(row.id))
  }
  for (const id of requested) {
    if (!allowed.has(id))
      throw new RpcError('AgentNotAvailable', '该智能体不在此任务的可用范围内', { agentId: id })
  }
}

export interface TaskUserStatePatch {
  lastReadEventId?: number
  pinnedAt?: number | null
  watching?: boolean
  lastMentionEventId?: number | null
}

/** upsert 当前用户对任务的状态；未提供的列保持原值（insert 用默认值）。 */
export async function upsertTaskUserState(
  db: TaskTransaction,
  userId: number,
  taskId: number,
  patch: TaskUserStatePatch,
): Promise<void> {
  const now = Date.now()
  const base = { userId, taskId, updatedAt: now, ...patch }
  await db
    .insert(taskUserStates)
    .values(base)
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: { ...patch, updatedAt: now },
    })
}

/** @ 水位只增不减：取 old 与 eventId 的较大者。 */
export async function recordDirectMention(
  db: TaskTransaction,
  userId: number,
  taskId: number,
  eventId: number,
): Promise<void> {
  const now = Date.now()
  await db
    .insert(taskUserStates)
    .values({
      userId,
      taskId,
      watching: true,
      lastMentionEventId: eventId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: {
        watching: true,
        lastMentionEventId: sql`GREATEST(COALESCE(${taskUserStates.lastMentionEventId}, 0), ${eventId})`,
        updatedAt: now,
      },
    })
}
