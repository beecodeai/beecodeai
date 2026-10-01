import { and, arrayContains, eq, inArray, isNull, or } from 'drizzle-orm'
import { type CommittedChangeSet, recordTaskChange } from './committed-changes.js'
import { agents, computers, sessions, tasks } from './db/schema.js'
import type { AppliedTaskAgentChange } from './task-agent-changes.js'
import { recordTaskEvent, type TaskTransaction } from './task-events.js'

export interface UserRevocationResult {
  taskIds: number[]
  sessionIds: number[]
}

/**
 * 撤权事务内：清 userId 名下 Agent 在开放 Task 的引用，并结束相关 Session。
 *
 * - repoIds === undefined：全部库；显式数组：限定这些库（空数组 = 无需处理）。
 * - 只处理 status='open' 的任务；inTask/历史任务不动。
 * - ownerUserId 与 recurringAgentIds 直接更新并记 task.updated；Agent 成员/角色变化
 *   走 recordTaskEvent(agents_updated)，由 planner 把 Session 置 ended / agent_paused。
 */
export async function revokeUserFromOpenTasks(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  input: { userId: number; at: number; repoIds?: number[] },
): Promise<UserRevocationResult> {
  const { userId, at, repoIds } = input
  if (repoIds !== undefined && repoIds.length === 0) return { taskIds: [], sessionIds: [] }

  const owned = await tx
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(
      and(eq(computers.ownerUserId, userId), isNull(agents.deletedAt), isNull(computers.deletedAt)),
    )
  const ownedIds = new Set(owned.map((row) => Number(row.id)))

  const references = [
    eq(tasks.ownerUserId, userId),
    ...[...ownedIds].flatMap((agentId) => [
      arrayContains(tasks.agentIds, [agentId]),
      arrayContains(tasks.pausedAgentIds, [agentId]),
      eq(tasks.executorAgentId, agentId),
      eq(tasks.reviewerAgentId, agentId),
      arrayContains(tasks.recurringAgentIds, [agentId]),
    ]),
  ]
  const scope =
    repoIds === undefined ? undefined : or(...repoIds.map((repoId) => eq(tasks.repoId, repoId)))
  const candidates = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.status, 'open'), or(...references), scope))
    .orderBy(tasks.id)
    .for('update')

  const taskIds: number[] = []
  const sessionIds: number[] = []
  for (const task of candidates) {
    const nextActive = task.agentIds.filter((id) => !ownedIds.has(id))
    const nextPaused = task.pausedAgentIds.filter((id) => !ownedIds.has(id))
    const nextExecutor =
      task.executorAgentId !== null && ownedIds.has(task.executorAgentId)
        ? null
        : task.executorAgentId
    const nextReviewer =
      task.reviewerAgentId !== null && ownedIds.has(task.reviewerAgentId)
        ? null
        : task.reviewerAgentId
    const nextRecurring = task.recurringAgentIds.filter((id) => !ownedIds.has(id))
    const nextOwner =
      task.ownerUserId !== null && Number(task.ownerUserId) === userId ? null : task.ownerUserId

    const applied: AppliedTaskAgentChange[] = []
    if (nextExecutor !== task.executorAgentId)
      applied.push({
        action: 'assign_role',
        role: 'executor',
        fromAgentId: task.executorAgentId,
        toAgentId: null,
      })
    if (nextReviewer !== task.reviewerAgentId)
      applied.push({
        action: 'assign_role',
        role: 'reviewer',
        fromAgentId: task.reviewerAgentId,
        toAgentId: null,
      })
    for (const agentId of task.agentIds)
      if (ownedIds.has(agentId))
        applied.push({ action: 'remove_agent', agentId, fromStatus: 'active' })
    for (const agentId of task.pausedAgentIds)
      if (ownedIds.has(agentId))
        applied.push({ action: 'remove_agent', agentId, fromStatus: 'paused' })

    const recurringChanged = nextRecurring.length !== task.recurringAgentIds.length
    const ownerChanged = nextOwner !== task.ownerUserId
    if (!recurringChanged && !ownerChanged && applied.length === 0) continue

    if (recurringChanged || ownerChanged) {
      const [updated] = await tx
        .update(tasks)
        .set({
          ...(ownerChanged ? { ownerUserId: nextOwner } : {}),
          ...(recurringChanged
            ? {
                recurringAgentIds: nextRecurring,
                ...(task.isRecurring && nextRecurring.length === 0
                  ? { isRecurring: false, nextRunAt: null }
                  : {}),
              }
            : {}),
          updatedAt: at,
        })
        .where(eq(tasks.id, task.id))
        .returning()
      if (!updated) throw new Error('TaskNotFound')
      recordTaskChange(changes, 'updated', updated)
    }

    if (applied.length > 0) {
      const removedIds = [
        ...new Set(
          applied
            .filter(
              (change): change is Extract<AppliedTaskAgentChange, { action: 'remove_agent' }> =>
                change.action === 'remove_agent',
            )
            .map((change) => change.agentId),
        ),
      ]
      if (removedIds.length > 0) {
        const activeSessions = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.taskId, task.id),
              inArray(sessions.agentId, removedIds),
              eq(sessions.desiredState, 'active'),
            ),
          )
        sessionIds.push(...activeSessions.map((session) => session.id))
      }
      await recordTaskEvent(
        tx,
        {
          taskId: task.id,
          type: 'agents_updated',
          author: { type: 'system', id: null, taskId: null },
          changes: applied,
          task: {
            agentIds: nextActive,
            pausedAgentIds: nextPaused,
            executorAgentId: nextExecutor,
            reviewerAgentId: nextReviewer,
          },
          endReason: 'agent_paused',
          at,
        },
        changes,
      )
    }

    taskIds.push(task.id)
  }

  return { taskIds, sessionIds }
}
