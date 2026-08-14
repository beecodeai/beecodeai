import type Database from 'better-sqlite3'
import { stringArray, uuid } from './business-shared.js'
export type EndReason = 'task_lifecycle' | 'agent_paused' | 'close' | 'abandon' | 'computer_deleted'
export interface SessionEffect {
  sessionId: string
  taskId: string
  agentId: string
  computerId: string
}
export interface SessionPlan {
  ensure: SessionEffect[]
  stop: Array<SessionEffect & { reason: EndReason }>
}
export function planSessionTarget(
  db: Database.Database,
  taskId: string,
  at: number,
  options: { endReason?: EndReason } = {},
): SessionPlan {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as
    | Record<string, unknown>
    | undefined
  if (!task) throw new Error('TaskNotFound')
  const ensure: SessionEffect[] = [],
    stop: Array<SessionEffect & { reason: EndReason }> = [],
    activeIds = task.status === 'open' ? stringArray(task.agentIds) : []
  const rows = db
    .prepare("SELECT * FROM sessions WHERE taskId=? AND desiredState='active'")
    .all(taskId) as Record<string, unknown>[]
  for (const row of rows)
    if (!activeIds.includes(String(row.agentId))) {
      const reason =
        options.endReason ?? (task.status === 'closed' ? 'task_lifecycle' : 'agent_paused')
      db.prepare(
        "UPDATE sessions SET desiredState='ended',desiredReason=?,desiredEndedAt=?,updatedAt=? WHERE id=? AND desiredState='active'",
      ).run(reason, at, at, row.id)
      stop.push({ ...normalize(row), reason })
    }
  for (const agentId of activeIds) {
    const existing = db
      .prepare("SELECT * FROM sessions WHERE taskId=? AND agentId=? AND desiredState='active'")
      .get(taskId, agentId) as Record<string, unknown> | undefined
    if (existing) {
      ensure.push(normalize(existing))
      continue
    }
    const agent = db.prepare('SELECT computerId FROM agents WHERE id=?').get(agentId) as {
      computerId: string
    }
    const sessionId = uuid('session')
    db.prepare(
      "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(?,?,?,?,'active',?,?)",
    ).run(sessionId, taskId, agentId, agent.computerId, at, at)
    ensure.push({
      sessionId: sessionId,
      taskId: taskId,
      agentId: agentId,
      computerId: agent.computerId,
    })
  }
  return { ensure, stop }
}
function normalize(v: Record<string, unknown>): SessionEffect {
  return {
    sessionId: String(v.id),
    taskId: String(v.taskId),
    agentId: String(v.agentId),
    computerId: String(v.computerId),
  }
}
