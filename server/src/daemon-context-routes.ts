import { z } from 'zod'
import { parse, type Register, sql, strict, stringArray, taskRow } from './business-shared.js'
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
      strict({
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
      events: rows.slice(0, p.limit).map((r) => ({ ...r, payload: JSON.parse(String(r.payload)) })),
      readThroughEventId: watermark,
      hasMore: rows.length > p.limit,
    }
  })()
}
const context: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ sessionId: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId),
    refs = stringArray(a.task.referencedRepoIds).map((id) => {
      const r = db.prepare('SELECT * FROM repos WHERE id=?').get(id)
      if (!r) throw new RpcError('InternalError', 'Referenced repo is missing')
      return r
    })
  return {
    session: {
      id: a.session.id,
      taskId: a.session.taskId,
      agentId: a.session.agentId,
      computerId: a.session.computerId,
      desiredState: a.session.desiredState,
      desiredReason: a.session.desiredReason,
    },
    agent: {
      id: a.agent.id,
      displayName: a.agent.displayName,
      description: a.agent.description,
      runtimeType: a.agent.runtimeType,
      builtinModel: a.agent.builtinModel,
      providerId: a.agent.providerId,
      message_delivery_script: a.agent.message_delivery_script,
    },
    task: taskRow(a.task),
    repo: { ...a.repo, credentialIds: stringArray(a.repo.credentialIds) },
    referenced_repos: refs.map((r) => ({
      ...r,
      credentialIds: stringArray((r as Record<string, unknown>).credentialIds),
    })),
    agent_memory: db
      .prepare(
        'SELECT id,content,maintainedBy FROM agentMemories WHERE agentId=? AND deletedAt IS NULL ORDER BY id',
      )
      .all(a.agent.id),
    providerId: a.agent.providerId,
    credentialIds: credentialIds(db, a),
  }
}
const credential: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ sessionId: z.string(), credentialId: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  if (!credentialIds(db, a).includes(p.credentialId))
    throw new RpcError('PermissionDenied', 'Credential is not referenced')
  const c = db.prepare('SELECT * FROM credentials WHERE id=?').get(p.credentialId) as
    | Record<string, unknown>
    | undefined
  if (!c) throw new RpcError('ObjectNotFound', 'Credential not found')
  return {
    ...c,
    files: db
      .prepare(
        'SELECT name,content,contentEncoding,sizeBytes FROM credentialFiles WHERE credentialId=? ORDER BY name',
      )
      .all(p.credentialId),
  }
}
const provider: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ sessionId: z.string(), providerId: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.sessionId)
  if (a.agent.providerId !== p.providerId)
    throw new RpcError('PermissionDenied', 'Provider is not assigned')
  const r = db.prepare('SELECT * FROM modelProviders WHERE id=?').get(p.providerId) as
    | Record<string, unknown>
    | undefined
  if (!r) throw new RpcError('ObjectNotFound', 'Provider not found')
  return { ...r, env: JSON.parse(String(r.env)) }
}
export function registerDaemonContextRoutes(r: Register) {
  r('daemon/session/taskEventsCatchUp', catchUp)
  r('daemon/executionContext/get', context)
  r('daemon/credential/materialize', credential)
  r('daemon/provider/materialize', provider)
}
