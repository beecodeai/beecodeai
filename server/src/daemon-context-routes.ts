import { z } from 'zod'
import {
  IdSchema,
  numberArray,
  parse,
  type Register,
  repoRow,
  sql,
  taskRow,
} from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { listAgentMemoryState, renderEffectiveAgentMemory } from './services/agent-memory.js'
import { taskEventRow } from './task-events.js'

const catchUp: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        sessionId: IdSchema,
        afterEventId: z.number().int().min(0),
        limit: z.number().int().min(1).max(500),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  return db.transaction(() => {
    const watermark = Number(
        (
          db.prepare('SELECT lastEventId FROM tasks WHERE id=?').get(a.task.id) as {
            lastEventId: number | null
          }
        ).lastEventId ?? 0,
      ),
      rows = db
        .prepare('SELECT * FROM taskEvents WHERE taskId=? AND id>? AND id<=? ORDER BY id LIMIT ?')
        .all(a.task.id, p.afterEventId, watermark, p.limit + 1) as Record<string, unknown>[]
    return {
      items: rows.slice(0, p.limit).map(taskEventRow),
      agentIds: numberArray(a.task.agentIds),
      readThroughEventId: watermark,
      hasMore: rows.length > p.limit,
    }
  })()
}
const context: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        sessionId: IdSchema,
        taskId: z.number().int().positive().optional(),
        agentId: IdSchema.optional(),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  const referencedRepos = numberArray(a.task.referencedRepoIds).map((repoId) => {
    const repo = db.prepare('SELECT * FROM repos WHERE id=?').get(repoId) as
      | Record<string, unknown>
      | undefined
    if (!repo) throw new RpcError('InternalError', 'Referenced repo is missing')
    return repoRow(repo)
  })
  const memories = listAgentMemoryState(db, {
    actor: {
      author_type: 'agent',
      author_id: Number(a.agent.id),
      author_task_id: Number(a.task.id),
    },
    scopes: ['agent', 'repo'],
  })
    .memories.filter((memory) => memory.status === 'active')
    .sort((left, right) => left.id - right.id)
  return {
    session: {
      id: Number(a.session.id),
      taskId: Number(a.session.taskId),
      agentId: Number(a.session.agentId),
      computerId: Number(a.session.computerId),
    },
    agent: {
      id: Number(a.agent.id),
      computerId: Number(a.agent.computerId),
      name: String(a.agent.name),
      description: String(a.agent.description),
      providerId: a.agent.providerId === null ? null : Number(a.agent.providerId),
      runtimeType: String(a.agent.runtimeType),
      builtinModel: String(a.agent.builtinModel),
      order: a.agent.order === null ? null : Number(a.agent.order),
      createdAt: Number(a.agent.createdAt),
      updatedAt: Number(a.agent.updatedAt),
    },
    task: taskRow(a.task),
    repo: repoRow(a.repo),
    referencedRepos,
    agentMemory: renderEffectiveAgentMemory(memories),
    memories: memories.map((memory) => ({
      id: memory.id,
      agentId: memory.agent_id,
      repoId: memory.repo_id,
      scope: memory.scope,
      content: memory.content,
      maintainedBy: memory.maintained_by,
      createdAt: memory.created_at,
      updatedAt: memory.updated_at,
    })),
  }
}
const credential: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema, credentialId: IdSchema }), raw),
    db = sql(ctx)
  sessionAuthority(db, p.sessionId)
  const c = db.prepare('SELECT * FROM credentials WHERE id=?').get(p.credentialId) as
    | Record<string, unknown>
    | undefined
  if (!c) throw new RpcError('ObjectNotFound', 'Credential not found')
  return {
    credentialId: Number(c.id),
    envText: String(c.envText),
    files: (
      db
        .prepare(
          'SELECT name,content,contentEncoding,sizeBytes FROM credentialFiles WHERE credentialId=? ORDER BY name',
        )
        .all(p.credentialId) as Record<string, unknown>[]
    ).map((file) => ({
      name: String(file.name),
      content: String(file.content),
      contentEncoding: String(file.contentEncoding),
      sizeBytes: Number(file.sizeBytes),
    })),
  }
}
const provider: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema, providerId: IdSchema }), raw),
    db = sql(ctx)
  sessionAuthority(db, p.sessionId)
  const r = db.prepare('SELECT * FROM modelProviders WHERE id=?').get(p.providerId) as
    | Record<string, unknown>
    | undefined
  if (!r) throw new RpcError('ObjectNotFound', 'Provider not found')
  return { providerId: Number(r.id), env: JSON.parse(String(r.env)) }
}
export function registerDaemonContextRoutes(r: Register) {
  r('daemon/session/taskEventsCatchUp', catchUp)
  r('daemon/executionContext/get', context)
  r('daemon/credential/materialize', credential)
  r('daemon/provider/materialize', provider)
}
