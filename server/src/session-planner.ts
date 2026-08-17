import { and, eq } from 'drizzle-orm'
import { type CommittedChangeSet, recordSessionChange } from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { agents, sessions, tasks } from './db/schema.js'
import type { TaskTransaction } from './task-events.js'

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
  options: { endReason?: EndReason } = {},
  changes?: CommittedChangeSet,
): Promise<SessionPlan> {
  const action = async (tx: TaskTransaction): Promise<SessionPlan> => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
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
        .set({ desiredState: 'ended', desiredReason: reason, desiredEndedAt: at, updatedAt: at })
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
      const [agent] = await tx
        .select({ computerId: agents.computerId })
        .from(agents)
        .where(eq(agents.id, agentId))
      if (!agent) throw new Error('AgentNotFound')
      const [created] = await tx
        .insert(sessions)
        .values({
          taskId,
          agentId,
          computerId: agent.computerId,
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

  if (changes) return action(db as TaskTransaction)
  return (db as ServerOrm).transaction(action)
}

function normalize(v: typeof sessions.$inferSelect): SessionEffect {
  return {
    sessionId: v.id,
    taskId: v.taskId,
    agentId: v.agentId,
    computerId: v.computerId,
  }
}
