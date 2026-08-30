import { and, arrayContains, eq, inArray, isNull, or } from 'drizzle-orm'
import {
  type CommittedChangeSet,
  recordSessionChange,
  recordTaskChange,
} from './committed-changes.js'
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
  const activeSessions = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(inArray(sessions.agentId, [...deletedIds]), eq(sessions.desiredState, 'active')))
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

  for (const task of currentTasks) {
    const nextActive = task.agentIds.filter((id) => !deletedIds.has(id))
    const nextPaused = task.pausedAgentIds.filter((id) => !deletedIds.has(id))
    const nextExecutor =
      task.executorAgentId !== null && deletedIds.has(task.executorAgentId)
        ? null
        : task.executorAgentId
    const nextReviewer =
      task.reviewerAgentId !== null && deletedIds.has(task.reviewerAgentId)
        ? null
        : task.reviewerAgentId
    const nextRecurring = task.recurringAgentIds.filter((id) => !deletedIds.has(id))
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
      if (deletedIds.has(agentId))
        applied.push({ action: 'remove_agent', agentId, fromStatus: 'active' })
    for (const agentId of task.pausedAgentIds)
      if (deletedIds.has(agentId))
        applied.push({ action: 'remove_agent', agentId, fromStatus: 'paused' })

    const recurringChanged = nextRecurring.length !== task.recurringAgentIds.length
    if (recurringChanged) {
      const [updated] = await tx
        .update(tasks)
        .set({ recurringAgentIds: nextRecurring, updatedAt: at })
        .where(eq(tasks.id, task.id))
        .returning()
      if (!updated) throw new Error('TaskNotFound')
      if (applied.length === 0) recordTaskChange(changes, 'updated', updated)
    }
    if (applied.length > 0)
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
          endReason,
          at,
        },
        changes,
      )
    taskIds.push(task.id)
  }

  const ended = await tx
    .update(sessions)
    .set({
      desiredState: 'ended',
      desiredReason: endReason,
      desiredEndedAt: at,
      updatedAt: at,
    })
    .where(and(inArray(sessions.agentId, [...deletedIds]), eq(sessions.desiredState, 'active')))
    .returning()
  for (const session of ended) recordSessionChange(changes, 'updated', session)

  for (const agent of activeAgents)
    await tx
      .update(agents)
      .set({ name: `${agent.name} #${agent.id}`, deletedAt: at, updatedAt: at })
      .where(and(eq(agents.id, agent.id), isNull(agents.deletedAt)))

  return {
    agentIds: [...deletedIds],
    sessionIds: activeSessions.map((session) => session.id),
    taskIds,
  }
}
