import { and, arrayContains, eq, inArray, isNull, or } from 'drizzle-orm'
import { type CommittedChangeSet, recordTaskChange } from './committed-changes.js'
import { agents, sessions, tasks } from './db/schema.js'
import type { EndReason } from './session-planner.js'
import type { AppliedTaskAgentChange } from './task-agent-changes.js'
import { recordTaskEvent, type TaskTransaction } from './task-events.js'

export interface SoftDeleteAgentsResult {
  agentIds: number[]
  sessionIds: number[]
  taskIds: number[]
}

export async function softDeleteAgents(
  tx: TaskTransaction,
  requestedIds: number[],
  at: number,
  changes: CommittedChangeSet,
  endReason: Extract<EndReason, 'abandon' | 'computer_deleted'> = 'abandon',
): Promise<SoftDeleteAgentsResult> {
  const ids = [...new Set(requestedIds)]
  if (ids.length === 0) return { agentIds: [], sessionIds: [], taskIds: [] }

  const activeAgents = await tx
    .select()
    .from(agents)
    .where(and(inArray(agents.id, ids), isNull(agents.deletedAt)))
    .orderBy(agents.id)
    .for('update')
  if (activeAgents.length === 0) return { agentIds: [], sessionIds: [], taskIds: [] }

  const deletedIds = new Set(activeAgents.map((agent) => agent.id))
  // 不回写 teams.agentIds：团队编制/计数由 teamAgentsByIds 读侧过滤已删 Agent/电脑。
  const references = activeAgents.flatMap((agent) => [
    arrayContains(tasks.agentIds, [agent.id]),
    arrayContains(tasks.pausedAgentIds, [agent.id]),
    eq(tasks.executorAgentId, agent.id),
    eq(tasks.reviewerAgentId, agent.id),
    arrayContains(tasks.recurringAgentIds, [agent.id]),
  ])
  const currentTasks = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.status, 'open'), or(...references)))
    .orderBy(tasks.id)
    .for('update')
  const taskIds: number[] = []
  const sessionIds: number[] = []

  for (const task of currentTasks) {
    const recurring = task.isRecurring && task.recurringAgentIds.length > 0
    const seriesExecutor = task.recurringAgentIds[0] ?? null
    const seriesReviewer = task.recurringAgentIds[1] ?? null
    const executorDeleted = seriesExecutor !== null && deletedIds.has(seriesExecutor)
    const reviewerDeleted = seriesReviewer !== null && deletedIds.has(seriesReviewer)
    // 删执行者：这一轮停止、成员清空、系列清空并暂停；删审查者：系列只留执行者，执行者兼任。
    const stopThisRound = executorDeleted && recurring
    const nextActive = stopThisRound
      ? []
      : task.agentIds.filter((id) => !deletedIds.has(id))
    const nextPaused = stopThisRound
      ? []
      : task.pausedAgentIds.filter((id) => !deletedIds.has(id))
    const nextExecutor =
      stopThisRound || (task.executorAgentId !== null && deletedIds.has(task.executorAgentId))
        ? null
        : task.executorAgentId
    let nextReviewer =
      stopThisRound || (task.reviewerAgentId !== null && deletedIds.has(task.reviewerAgentId))
        ? null
        : task.reviewerAgentId
    let nextRecurring = task.recurringAgentIds.filter((id) => !deletedIds.has(id))
    let nextRunAt = task.nextRunAt
    let content: string | undefined

    if (recurring) {
      if (executorDeleted) {
        nextRecurring = []
        nextRunAt = null
        nextReviewer = null
        content = '执行者已删除，重复已暂停'
      } else if (reviewerDeleted) {
        nextRecurring = nextRecurring.filter((id) => id !== seriesReviewer)
        if (nextActive.length > 0) nextReviewer = nextExecutor
        content = '审查者已删除，执行者兼任审查'
      } else if (nextRecurring.length === 0) {
        // 历史数据 / 异常：系列为空时暂停，交给用户重新选，不再每个周期报错。
        nextRunAt = null
        content = '执行者已删除，重复已暂停'
      }
    }

    const applied: AppliedTaskAgentChange[] = []
    if (nextExecutor !== task.executorAgentId)
      applied.push({
        action: 'assign_role',
        role: 'executor',
        fromAgentId: task.executorAgentId,
        toAgentId: nextExecutor,
      })
    if (nextReviewer !== task.reviewerAgentId)
      applied.push({
        action: 'assign_role',
        role: 'reviewer',
        fromAgentId: task.reviewerAgentId,
        toAgentId: nextReviewer,
      })
    for (const agentId of task.agentIds)
      if (stopThisRound || deletedIds.has(agentId))
        applied.push({ action: 'remove_agent', agentId, fromStatus: 'active' })
    for (const agentId of task.pausedAgentIds)
      if (stopThisRound || deletedIds.has(agentId))
        applied.push({ action: 'remove_agent', agentId, fromStatus: 'paused' })

    const recurringChanged =
      nextRecurring.length !== task.recurringAgentIds.length || nextRunAt !== task.nextRunAt
    if (recurringChanged || applied.length > 0) {
      const [updated] = await tx
        .update(tasks)
        .set({
          ...(recurringChanged
            ? { recurringAgentIds: nextRecurring, nextRunAt, isRecurring: task.isRecurring }
            : {}),
          ...(applied.length > 0
            ? {
                agentIds: nextActive,
                pausedAgentIds: nextPaused,
                executorAgentId: nextExecutor,
                reviewerAgentId: nextReviewer,
              }
            : {}),
          updatedAt: at,
        })
        .where(eq(tasks.id, task.id))
        .returning()
      if (!updated) throw new Error('TaskNotFound')
      if (applied.length === 0) recordTaskChange(changes, 'updated', updated)
    }
    if (applied.length > 0 || recurringChanged) {
      if (applied.length > 0) {
        const activeSessions = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.taskId, task.id),
              ...(stopThisRound ? [] : [inArray(sessions.agentId, [...deletedIds])]),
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
          ...(content === undefined ? {} : { content }),
          ...(applied.length > 0 ? { endReason } : {}),
          at,
        },
        changes,
      )
    }
    taskIds.push(task.id)
  }

  for (const agent of activeAgents)
    await tx
      .update(agents)
      .set({ deletedAt: at, updatedAt: at })
      .where(and(eq(agents.id, agent.id), isNull(agents.deletedAt)))

  return {
    agentIds: [...deletedIds],
    sessionIds: [...new Set(sessionIds)],
    taskIds,
  }
}
