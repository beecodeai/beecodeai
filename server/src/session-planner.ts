import type Database from 'better-sqlite3'
import { stringArray, uuid } from './business-shared.js'
export type EndReason = 'task_lifecycle' | 'agent_paused' | 'close' | 'abandon' | 'computer_deleted'
export interface SessionEffect {
  session_id: string
  task_id: string
  agent_id: string
  computer_id: string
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
    activeIds = task.status === 'open' ? stringArray(task.agent_ids) : []
  const rows = db
    .prepare("SELECT * FROM sessions WHERE task_id=? AND desired_state='active'")
    .all(taskId) as Record<string, unknown>[]
  for (const row of rows)
    if (!activeIds.includes(String(row.agent_id))) {
      const reason =
        options.endReason ?? (task.status === 'closed' ? 'task_lifecycle' : 'agent_paused')
      db.prepare(
        "UPDATE sessions SET desired_state='ended',desired_reason=?,desired_ended_at=?,updated_at=? WHERE id=? AND desired_state='active'",
      ).run(reason, at, at, row.id)
      stop.push({ ...normalize(row), reason })
    }
  for (const agentId of activeIds) {
    const existing = db
      .prepare("SELECT * FROM sessions WHERE task_id=? AND agent_id=? AND desired_state='active'")
      .get(taskId, agentId) as Record<string, unknown> | undefined
    if (existing) {
      ensure.push(normalize(existing))
      continue
    }
    const agent = db.prepare('SELECT computer_id FROM agents WHERE id=?').get(agentId) as {
      computer_id: string
    }
    const sessionId = uuid('session')
    db.prepare(
      "INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)",
    ).run(sessionId, taskId, agentId, agent.computer_id, at, at)
    ensure.push({
      session_id: sessionId,
      task_id: taskId,
      agent_id: agentId,
      computer_id: agent.computer_id,
    })
  }
  return { ensure, stop }
}
function normalize(v: Record<string, unknown>): SessionEffect {
  return {
    session_id: String(v.id),
    task_id: String(v.task_id),
    agent_id: String(v.agent_id),
    computer_id: String(v.computer_id),
  }
}
