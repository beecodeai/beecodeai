import type Database from 'better-sqlite3'
import { RpcError } from './rpc.js'
export type SessionAuthority = {
  session: Record<string, unknown>
  computer: Record<string, unknown>
  task: Record<string, unknown>
  agent: Record<string, unknown>
  repo: Record<string, unknown>
}
export function sessionAuthority(db: Database.Database, id: string): SessionAuthority {
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!session) throw new RpcError('SessionNotFound', 'Session not found', { session_id: id })
  const computer = db.prepare('SELECT * FROM computers WHERE id=?').get(session.computer_id) as
    | Record<string, unknown>
    | undefined
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(session.task_id) as
    | Record<string, unknown>
    | undefined
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(session.agent_id) as
    | Record<string, unknown>
    | undefined
  const repo = task
    ? (db.prepare('SELECT * FROM repos WHERE id=?').get(task.repo_id) as
        | Record<string, unknown>
        | undefined)
    : undefined
  if (!computer || !task || !agent || !repo)
    throw new RpcError('InternalError', 'Canonical session relationship is broken')
  if (computer.deleted_at !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computer_id: computer.id })
  return { session, computer, task, agent, repo }
}
