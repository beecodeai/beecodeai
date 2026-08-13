import { z } from 'zod'
import { parse, type Register, sql, strict, stringArray, taskRow } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import { RpcError, type RpcHandler } from './rpc.js'

function credentialIds(db: ReturnType<typeof sql>, a: ReturnType<typeof sessionAuthority>) {
  const ids = new Set([
    ...stringArray(a.task.credential_ids),
    ...stringArray(a.repo.credential_ids),
  ])
  for (const id of stringArray(a.task.referenced_repo_ids)) {
    const r = db.prepare('SELECT credential_ids FROM repos WHERE id=?').get(id) as
      | { credential_ids: string }
      | undefined
    if (!r) throw new RpcError('InternalError', 'Referenced repo is missing')
    for (const c of stringArray(r.credential_ids)) ids.add(c)
  }
  return [...ids]
}
const catchUp: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        session_id: z.string(),
        after_event_id: z.number().int().min(0),
        limit: z.number().int().min(1).max(500),
      }),
      raw,
    ),
    db = sql(ctx),
    a = sessionAuthority(db, p.session_id)
  return db.transaction(() => {
    const watermark = Number(
        (
          db.prepare('SELECT last_event_id FROM tasks WHERE id=?').get(a.task.id) as {
            last_event_id: number | null
          }
        ).last_event_id ?? 0,
      ),
      rows = db
        .prepare('SELECT * FROM task_events WHERE task_id=? AND id>? AND id<=? ORDER BY id LIMIT ?')
        .all(a.task.id, p.after_event_id, watermark, p.limit + 1) as Record<string, unknown>[]
    return {
      events: rows.slice(0, p.limit).map((r) => ({ ...r, payload: JSON.parse(String(r.payload)) })),
      read_through_event_id: watermark,
      has_more: rows.length > p.limit,
    }
  })()
}
const context: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ session_id: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.session_id),
    refs = stringArray(a.task.referenced_repo_ids).map((id) => {
      const r = db.prepare('SELECT * FROM repos WHERE id=?').get(id)
      if (!r) throw new RpcError('InternalError', 'Referenced repo is missing')
      return r
    })
  return {
    session: {
      id: a.session.id,
      task_id: a.session.task_id,
      agent_id: a.session.agent_id,
      computer_id: a.session.computer_id,
      desired_state: a.session.desired_state,
      desired_reason: a.session.desired_reason,
    },
    agent: {
      id: a.agent.id,
      display_name: a.agent.display_name,
      description: a.agent.description,
      runtime_type: a.agent.runtime_type,
      builtin_model: a.agent.builtin_model,
      provider_id: a.agent.provider_id,
      message_delivery_script: a.agent.message_delivery_script,
    },
    task: taskRow(a.task),
    repo: { ...a.repo, credential_ids: stringArray(a.repo.credential_ids) },
    referenced_repos: refs.map((r) => ({
      ...r,
      credential_ids: stringArray((r as Record<string, unknown>).credential_ids),
    })),
    agent_memory: db
      .prepare(
        'SELECT id,content,maintained_by FROM agent_memories WHERE agent_id=? AND deleted_at IS NULL ORDER BY id',
      )
      .all(a.agent.id),
    provider_id: a.agent.provider_id,
    credential_ids: credentialIds(db, a),
  }
}
const credential: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ session_id: z.string(), credential_id: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.session_id)
  if (!credentialIds(db, a).includes(p.credential_id))
    throw new RpcError('PermissionDenied', 'Credential is not referenced')
  const c = db.prepare('SELECT * FROM credentials WHERE id=?').get(p.credential_id) as
    | Record<string, unknown>
    | undefined
  if (!c) throw new RpcError('ObjectNotFound', 'Credential not found')
  return {
    ...c,
    files: db
      .prepare(
        'SELECT name,content,content_encoding,size_bytes FROM credential_files WHERE credential_id=? ORDER BY name',
      )
      .all(p.credential_id),
  }
}
const provider: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ session_id: z.string(), provider_id: z.string() }), raw),
    db = sql(ctx),
    a = sessionAuthority(db, p.session_id)
  if (a.agent.provider_id !== p.provider_id)
    throw new RpcError('PermissionDenied', 'Provider is not assigned')
  const r = db.prepare('SELECT * FROM model_providers WHERE id=?').get(p.provider_id) as
    | Record<string, unknown>
    | undefined
  if (!r) throw new RpcError('ObjectNotFound', 'Provider not found')
  return { ...r, env: JSON.parse(String(r.env)) }
}
export function registerDaemonContextRoutes(r: Register) {
  r('daemon/session/task-events-catch-up', catchUp)
  r('daemon/execution-context/get', context)
  r('daemon/credential/materialize', credential)
  r('daemon/provider/materialize', provider)
}
