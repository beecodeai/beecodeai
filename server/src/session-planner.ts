import type Database from 'better-sqlite3'
import { numberArray } from './business-shared.js'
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
export function planSessionTarget(
  db: Database.Database,
  taskId: number,
  at: number,
  options: { endReason?: EndReason } = {},
): SessionPlan {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as
    | Record<string, unknown>
    | undefined
  if (!task) throw new Error('TaskNotFound')
  const ensure: SessionEffect[] = [],
    stop: Array<SessionEffect & { reason: EndReason }> = [],
    activeIds = task.status === 'open' ? numberArray(task.agentIds) : []
  const rows = db
    .prepare("SELECT * FROM sessions WHERE taskId=? AND desiredState='active'")
    .all(taskId) as Record<string, unknown>[]
  for (const row of rows)
    if (!activeIds.includes(Number(row.agentId))) {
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
      computerId: number
    }
    const result = db
      .prepare(
        "INSERT INTO sessions(taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(?,?,?,'active',?,?)",
      )
      .run(taskId, agentId, agent.computerId, at, at)
    ensure.push({
      sessionId: Number(result.lastInsertRowid),
      taskId,
      agentId,
      computerId: agent.computerId,
    })
  }
  return { ensure, stop }
}
function normalize(v: Record<string, unknown>): SessionEffect {
  return {
    sessionId: Number(v.id),
    taskId: Number(v.taskId),
    agentId: Number(v.agentId),
    computerId: Number(v.computerId),
  }
}
