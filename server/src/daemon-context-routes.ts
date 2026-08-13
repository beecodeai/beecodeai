import { z } from 'zod'
import { parse, type Register, repoRow, sql, stringArray, taskRow } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import { RpcError, type RpcHandler } from './rpc.js'

function credentialIds(db: ReturnType<typeof sql>, a: ReturnType<typeof sessionAuthority>) {
  const ids = new Set([...stringArray(a.task.credentialIds), ...stringArray(a.repo.credentialIds)])
  for (const id of stringArray(a.task.referencedRepoIds)) {
    const r = db.prepare('SELECT credentialIds FROM repos WHERE id=?').get(id) as
      | { credentialIds: string }
      | undefined
    if (!r) throw new RpcError('InternalError', 'Referenced repo is missing')
    for (const c of stringArray(r.credentialIds)) ids.add(c)
  }
  return [...ids]
}
const catchUp: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        sessionId: z.string(),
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
      items: rows.slice(0, p.limit).map((r) => ({
        id: Number(r.id),
        taskId: String(r.taskId),
        type: String(r.type),
        authorId: r.authorId === null ? null : String(r.authorId),
        authorType: String(r.authorType),
        authorTaskId: r.authorTaskId === null ? null : String(r.authorTaskId),
        createdAt: Number(r.createdAt),
        ...(JSON.parse(String(r.payload)) as Record<string, unknown>),
      })),
      readThroughEventId: watermark,
      hasMore: rows.length > p.limit,
    }
  })()
}
const context: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        sessionId: z.string(),
        taskId: z.string().optional(),
        agentId: z.string().optional(),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  if (p.taskId !== undefined && p.taskId !== a.task.id)
    throw new RpcError('PermissionDenied', 'Task does not match Session authority')
  if (p.agentId !== undefined && p.agentId !== a.agent.id)
    throw new RpcError('PermissionDenied', 'Agent does not match Session authority')
  const referencedRepos = stringArray(a.task.referencedRepoIds).map((repoId) => {
    const repo = db.prepare('SELECT * FROM repos WHERE id=?').get(repoId) as
      | Record<string, unknown>
      | undefined
    if (!repo) throw new RpcError('InternalError', 'Referenced repo is missing')
    return repoRow(repo)
  })
  return {
    session: {
      id: String(a.session.id),
      taskId: String(a.session.taskId),
      agentId: String(a.session.agentId),
      computerId: String(a.session.computerId),
    },
    agent: {
      id: String(a.agent.id),
      computerId: String(a.agent.computerId),
      displayName: String(a.agent.displayName),
      description: String(a.agent.description),
      providerId: a.agent.providerId === null ? null : String(a.agent.providerId),
      runtimeType: String(a.agent.runtimeType),
      builtinModel: String(a.agent.builtinModel),
      order: a.agent.order === null ? null : Number(a.agent.order),
      createdAt: Number(a.agent.createdAt),
      updatedAt: Number(a.agent.updatedAt),
    },
    task: taskRow(a.task),
    repo: repoRow(a.repo),
    referencedRepos,
    memories: (
      db
        .prepare(
          'SELECT id,agentId,content,maintainedBy,createdAt,updatedAt FROM agentMemories WHERE agentId=? AND deletedAt IS NULL ORDER BY id',
        )
        .all(a.agent.id) as Record<string, unknown>[]
    ).map((memory) => ({
      id: Number(memory.id),
      agentId: String(memory.agentId),
      content: String(memory.content),
      maintainedBy: String(memory.maintainedBy),
      createdAt: Number(memory.createdAt),
      updatedAt: Number(memory.updatedAt),
    })),
  }
}
const credential: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: z.string(), credentialId: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  if (!credentialIds(db, a).includes(p.credentialId))
    throw new RpcError('PermissionDenied', 'Credential is not referenced')
  const c = db.prepare('SELECT * FROM credentials WHERE id=?').get(p.credentialId) as
    | Record<string, unknown>
    | undefined
  if (!c) throw new RpcError('ObjectNotFound', 'Credential not found')
  return {
    credentialId: String(c.id),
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
  const p = parse(z.object({ sessionId: z.string(), providerId: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  if (a.agent.providerId !== p.providerId)
    throw new RpcError('PermissionDenied', 'Provider is not assigned')
  const r = db.prepare('SELECT * FROM modelProviders WHERE id=?').get(p.providerId) as
    | Record<string, unknown>
    | undefined
  if (!r) throw new RpcError('ObjectNotFound', 'Provider not found')
  return { providerId: String(r.id), env: JSON.parse(String(r.env)) }
}
export function registerDaemonContextRoutes(r: Register) {
  r('daemon/session/taskEventsCatchUp', catchUp)
  r('daemon/executionContext/get', context)
  r('daemon/credential/materialize', credential)
  r('daemon/provider/materialize', provider)
}
