import { eq } from 'drizzle-orm'
import { computerSafeColumns } from './computer-columns.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, repos, sessions, tasks, teams } from './db/schema.js'
import { RpcError } from './rpc.js'

export type SessionAuthority = {
  session: Record<string, unknown>
  computer: Record<string, unknown>
  task: Record<string, unknown>
  agent: Record<string, unknown>
  repo: Record<string, unknown> | null
  team: Record<string, unknown>
}

export async function sessionAuthority(db: ServerOrm, id: number): Promise<SessionAuthority> {
  const [row] = await db
    .select({
      session: sessions,
      computer: computerSafeColumns,
      task: tasks,
      agent: agents,
      repo: repos,
      team: teams,
    })
    .from(sessions)
    .leftJoin(computers, eq(computers.id, sessions.computerId))
    .leftJoin(tasks, eq(tasks.id, sessions.taskId))
    .leftJoin(agents, eq(agents.id, sessions.agentId))
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .leftJoin(teams, eq(teams.id, tasks.teamId))
    .where(eq(sessions.id, id))
  if (!row) throw new RpcError('SessionNotFound', 'Session not found', { sessionId: id })
  if (!row.computer || !row.task || !row.agent || !row.team)
    throw new RpcError('InternalError', 'Canonical session relationship is broken')
  if (row.agent.deletedAt !== null)
    throw new RpcError('ObjectNotFound', 'Agent not found', {
      objectType: 'agent',
      objectId: String(row.agent.id),
    })
  if (row.computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: row.computer.id })
  return row as SessionAuthority
}
