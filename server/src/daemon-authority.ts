import type Database from 'better-sqlite3'
import { RpcError } from './rpc.js'
export type SessionAuthority = {
  session: Record<string, unknown>
  computer: Record<string, unknown>
  task: Record<string, unknown>
  agent: Record<string, unknown>
  repo: Record<string, unknown>
}
export function sessionAuthority(db: Database.Database, id: number): SessionAuthority {
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!session) throw new RpcError('SessionNotFound', 'Session not found', { sessionId: id })
  const computer = db.prepare('SELECT * FROM computers WHERE id=?').get(session.computerId) as
    | Record<string, unknown>
    | undefined
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(session.taskId) as
    | Record<string, unknown>
    | undefined
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(session.agentId) as
    | Record<string, unknown>
    | undefined
  const repo = task
    ? (db.prepare('SELECT * FROM repos WHERE id=?').get(task.repoId) as
        | Record<string, unknown>
        | undefined)
    : undefined
  if (!computer || !task || !agent || !repo)
    throw new RpcError('InternalError', 'Canonical session relationship is broken')
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: computer.id })
  return { session, computer, task, agent, repo }
}
