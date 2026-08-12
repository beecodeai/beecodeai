import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { RRule } from 'rrule'
import { z } from 'zod'
import { RpcError, type RpcHandler } from './rpc.js'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw)
  if (!r.success)
    throw new RpcError('InvalidParams', r.error.issues[0]?.message ?? 'Invalid params')
  return r.data
}
function sql(ctx: Parameters<RpcHandler>[0]): Database.Database {
  return ctx.deps.db.sqlite
}
function get(
  db: Database.Database,
  table: string,
  id: string,
): Record<string, unknown> | undefined {
  return db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as
    | Record<string, unknown>
    | undefined
}
function nf(type: string, id: string): never {
  throw new RpcError('ObjectNotFound', `${type} not found`, { object_type: type, object_id: id })
}
function stamp() {
  return Date.now()
}
function uuid(prefix: string) {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}
function arr(v: unknown): string[] {
  const x = JSON.parse(v as string) as unknown
  if (!Array.isArray(x) || !x.every((i) => typeof i === 'string'))
    throw new Error('InvalidCanonicalJson')
  return x
}
function task(row: Record<string, unknown>) {
  return {
    ...row,
    agent_ids: arr(row.agent_ids),
    paused_agent_ids: arr(row.paused_agent_ids),
    related_ids: arr(row.related_ids),
    recurring_agent_ids: arr(row.recurring_agent_ids),
    credential_ids: arr(row.credential_ids),
    referenced_repo_ids: arr(row.referenced_repo_ids),
    is_recurring: Boolean(row.is_recurring),
    privileged_mode: Boolean(row.privileged_mode),
    auto_follow_up_enabled: Boolean(row.auto_follow_up_enabled),
  }
}
function append(
  db: Database.Database,
  input: {
    taskId: string
    type: string
    payload: Record<string, unknown>
    author?: Author
    at?: number
  },
) {
  const author = input.author ?? { type: 'human' as const, id: null, taskId: null }
  const at = input.at ?? stamp()
  const r = db
    .prepare(
      'INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      input.taskId,
      input.type,
      author.id,
      author.type,
      author.taskId,
      at,
      JSON.stringify(input.payload),
    )
  db.prepare('UPDATE tasks SET last_event_id=?,updated_at=? WHERE id=?').run(
    Number(r.lastInsertRowid),
    at,
    input.taskId,
  )
  return Number(r.lastInsertRowid)
}
type Author = { type: 'human' | 'agent' | 'system'; id: string | null; taskId: string | null }
type Context = {
  server_url: string
  daemon_url: string
  session_id: string
  agent_id: string
  task_id: string
}
function parseContext(encoded: string): Context {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded))
    throw new RpcError('InvalidParams', 'Invalid Session context')
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString())
  } catch {
    throw new RpcError('InvalidParams', 'Invalid Session context')
  }
  const r = strict({
    server_url: z.url(),
    daemon_url: z.url(),
    session_id: z.string().min(1),
    agent_id: z.string().min(1),
    task_id: z.string().min(1),
  }).safeParse(value)
  if (!r.success) throw new RpcError('InvalidParams', 'Invalid Session context')
  for (const url of [r.data.server_url, r.data.daemon_url]) {
    const u = new URL(url)
    if (!['http:', 'https:'].includes(u.protocol) || u.search || u.hash)
      throw new RpcError('InvalidParams', 'Invalid Session context URL')
  }
  return r.data
}
export function resolveRequestAuthor(ctx: Parameters<RpcHandler>[0]): Author {
  if (!ctx.sessionContext) return { type: 'human', id: null, taskId: null }
  const c = parseContext(ctx.sessionContext)
  const session = get(sql(ctx), 'sessions', c.session_id)
  if (!session)
    throw new RpcError('SessionNotFound', 'Session not found', { session_id: c.session_id })
  if (session.task_id !== c.task_id || session.agent_id !== c.agent_id)
    throw new RpcError('PermissionDenied', 'Session context relation mismatch')
  const t = get(sql(ctx), 'tasks', c.task_id)
  if (!t) nf('task', c.task_id)
  if (![...arr(t.agent_ids), ...arr(t.paused_agent_ids)].includes(c.agent_id))
    throw new RpcError('PermissionDenied', 'Agent is not a Task member')
  return { type: 'agent', id: c.agent_id, taskId: c.task_id }
}
export function ensureRequestAuthorNotSpoofed(raw: Record<string, unknown>, a: Author) {
  for (const [key, want] of [
    ['author_type', a.type],
    ['author_id', a.id],
    ['author_task_id', a.taskId],
  ] as const)
    if (raw[key] !== undefined && raw[key] !== want)
      throw new RpcError('InvalidParams', 'Author conflicts with Session context')
}

const credentialSchema = {
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
  files: z
    .array(
      strict({
        name: z.string().min(1),
        content: z.string(),
        content_encoding: z.enum(['utf8', 'base64']),
      }),
    )
    .optional(),
}
const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1), ...credentialSchema }), raw)
  const db = sql(ctx),
    t = stamp()
  const tx = db.transaction(() => {
    try {
      db.prepare('INSERT INTO credentials VALUES(?,?,?,?,?,?,?)').run(
        p.id,
        p.name ?? '',
        p.description ?? '',
        p.instructions ?? '',
        p.env_text ?? '',
        t,
        t,
      )
    } catch {
      throw new RpcError('ObjectAlreadyExists', 'Credential already exists')
    }
    for (const f of p.files ?? [])
      db.prepare(
        'INSERT INTO credential_files(credential_id,name,content,content_encoding,size_bytes,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      ).run(p.id, f.name, f.content, f.content_encoding, Buffer.byteLength(f.content), t, t)
  })
  tx()
  return credentialDetail(db, p.id)
}
function credentialDetail(db: Database.Database, id: string) {
  const c = get(db, 'credentials', id)
  if (!c) nf('credential', id)
  return {
    ...c,
    files: db
      .prepare(
        'SELECT name,content,content_encoding,size_bytes FROM credential_files WHERE credential_id=? ORDER BY name',
      )
      .all(id),
  }
}
const credentialList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    credentials: sql(ctx)
      .prepare(
        'SELECT id,name,description,instructions,created_at,updated_at FROM credentials ORDER BY id',
      )
      .all(),
  }
}
const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  return credentialDetail(sql(ctx), p.id)
}
const credentialUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), ...credentialSchema }), raw)
  const db = sql(ctx)
  if (!get(db, 'credentials', p.id)) nf('credential', p.id)
  const tx = db.transaction(() => {
    const keys = ['name', 'description', 'instructions', 'env_text'] as const,
      sets: string[] = [],
      vals: unknown[] = []
    for (const k of keys)
      if (p[k] !== undefined) {
        sets.push(`${k}=?`)
        vals.push(p[k])
      }
    sets.push('updated_at=?')
    vals.push(stamp(), p.id)
    db.prepare(`UPDATE credentials SET ${sets.join(',')} WHERE id=?`).run(...vals)
    if (p.files) {
      db.prepare('DELETE FROM credential_files WHERE credential_id=?').run(p.id)
      for (const f of p.files)
        db.prepare(
          'INSERT INTO credential_files(credential_id,name,content,content_encoding,size_bytes,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        ).run(
          p.id,
          f.name,
          f.content,
          f.content_encoding,
          Buffer.byteLength(f.content),
          stamp(),
          stamp(),
        )
    }
  })
  tx()
  return credentialDetail(db, p.id)
}
const credentialDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx)
  if (!get(db, 'credentials', p.id)) nf('credential', p.id)
  const used = db
    .prepare(
      `SELECT 1 FROM repos WHERE EXISTS(SELECT 1 FROM json_each(credential_ids) WHERE value=?) UNION ALL SELECT 1 FROM tasks WHERE EXISTS(SELECT 1 FROM json_each(credential_ids) WHERE value=?) LIMIT 1`,
    )
    .get(p.id, p.id)
  if (used) throw new RpcError('ObjectInUse', 'Credential is in use')
  db.transaction(() => {
    db.prepare('DELETE FROM credential_files WHERE credential_id=?').run(p.id)
    db.prepare('DELETE FROM credentials WHERE id=?').run(p.id)
  })()
  return { deleted: true }
}

const providerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        id: z.string(),
        env: z.record(z.string(), z.string()).optional(),
        order: z.number().int().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx),
    t = stamp()
  try {
    db.prepare('INSERT INTO model_providers VALUES(?,?,?,?,?)').run(
      p.id,
      JSON.stringify(p.env ?? {}),
      p.order ?? null,
      t,
      t,
    )
  } catch {
    throw new RpcError('ObjectAlreadyExists', 'Provider already exists')
  }
  return providerDetail(db, p.id)
}
function providerDetail(db: Database.Database, id: string) {
  const p = get(db, 'model_providers', id)
  if (!p) nf('model_provider', id)
  return { ...p, env: JSON.parse(p.env as string) }
}
const providerList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    model_providers: sql(ctx)
      .prepare(
        'SELECT id,"order",created_at,updated_at FROM model_providers ORDER BY "order" IS NULL,"order",id',
      )
      .all(),
  }
}
const providerGet: RpcHandler = async (ctx, raw) =>
  providerDetail(sql(ctx), parse(strict({ id: z.string() }), raw).id)
const providerUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        id: z.string(),
        env: z.record(z.string(), z.string()).optional(),
        order: z.number().int().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'model_providers', p.id)) nf('model_provider', p.id)
  db.prepare(
    'UPDATE model_providers SET env=COALESCE(?,env),"order"=COALESCE(?,"order"),updated_at=? WHERE id=?',
  ).run(p.env ? JSON.stringify(p.env) : null, p.order ?? null, stamp(), p.id)
  return providerDetail(db, p.id)
}
const providerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx)
  if (!get(db, 'model_providers', p.id)) nf('model_provider', p.id)
  if (db.prepare('SELECT 1 FROM agents WHERE provider_id=? LIMIT 1').get(p.id))
    throw new RpcError('ObjectInUse', 'Provider is in use')
  db.prepare('DELETE FROM model_providers WHERE id=?').run(p.id)
  return { deleted: true }
}

const collectionCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        name: z.string().min(1),
        repo_ids: z.array(z.string()).optional(),
        order: z.number().int().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  for (const id of new Set(p.repo_ids ?? [])) if (!get(db, 'repos', id)) nf('repo', id)
  const t = stamp(),
    r = db
      .prepare(
        'INSERT INTO collections(name,repo_ids,"order",created_at,updated_at) VALUES(?,?,?,?,?)',
      )
      .run(p.name, JSON.stringify([...new Set(p.repo_ids ?? [])]), p.order ?? 0, t, t)
  return collection(db, Number(r.lastInsertRowid))
}
function collection(db: Database.Database, id: number) {
  const r = db.prepare('SELECT * FROM collections WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) nf('collection', String(id))
  return { ...r, repo_ids: arr(r.repo_ids) }
}
const collectionList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    collections: (
      sql(ctx).prepare('SELECT * FROM collections ORDER BY "order",id').all() as Record<
        string,
        unknown
      >[]
    ).map((r) => ({ ...r, repo_ids: arr(r.repo_ids) })),
  }
}
const collectionGet: RpcHandler = async (ctx, raw) =>
  collection(sql(ctx), parse(strict({ id: z.number().int() }), raw).id)
const collectionUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        id: z.number().int(),
        name: z.string().min(1).optional(),
        repo_ids: z.array(z.string()).optional(),
        order: z.number().int().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  collection(db, p.id)
  for (const id of new Set(p.repo_ids ?? [])) if (!get(db, 'repos', id)) nf('repo', id)
  db.prepare(
    'UPDATE collections SET name=COALESCE(?,name),repo_ids=COALESCE(?,repo_ids),"order"=COALESCE(?,"order"),updated_at=? WHERE id=?',
  ).run(
    p.name ?? null,
    p.repo_ids ? JSON.stringify([...new Set(p.repo_ids)]) : null,
    p.order ?? null,
    stamp(),
    p.id,
  )
  return collection(db, p.id)
}
const collectionDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
    db = sql(ctx)
  collection(db, p.id)
  db.prepare('DELETE FROM collections WHERE id=?').run(p.id)
  return { deleted: true }
}

function memory(db: Database.Database, id: number) {
  const r = db.prepare('SELECT * FROM agent_memories WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) nf('memory', String(id))
  return r
}
const memoryList: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ agent_id: z.string(), include_deleted: z.boolean().optional() }), raw)
  if (!get(sql(ctx), 'agents', p.agent_id)) nf('agent', p.agent_id)
  return {
    memories: sql(ctx)
      .prepare(
        `SELECT * FROM agent_memories WHERE agent_id=? ${p.include_deleted ? '' : 'AND deleted_at IS NULL'} ORDER BY id`,
      )
      .all(p.agent_id),
  }
}
const memoryAdd: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        agent_id: z.string(),
        content: z.string().min(1),
        maintained_by: z.enum(['human', 'agent']),
        created_task_id: z.string().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'agents', p.agent_id)) nf('agent', p.agent_id)
  const t = stamp(),
    r = db
      .prepare(
        'INSERT INTO agent_memories(agent_id,content,maintained_by,created_task_id,last_used_task_id,last_activated_at,created_at,updated_at,deleted_at) VALUES(?,?,?,?,NULL,?,?,?,NULL)',
      )
      .run(p.agent_id, p.content, p.maintained_by, p.created_task_id ?? null, t, t, t)
  return memory(db, Number(r.lastInsertRowid))
}
const memoryEdit: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int(), content: z.string().min(1) }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('UPDATE agent_memories SET content=?,updated_at=? WHERE id=?').run(
    p.content,
    stamp(),
    p.id,
  )
  return memory(db, p.id)
}
const memoryReinforce: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({ ids: z.array(z.number().int()).min(1), task_id: z.string().nullable().optional() }),
      raw,
    ),
    db = sql(ctx),
    t = stamp()
  for (const id of p.ids) {
    memory(db, id)
    db.prepare(
      'UPDATE agent_memories SET last_used_task_id=?,last_activated_at=?,updated_at=? WHERE id=?',
    ).run(p.task_id ?? null, t, t, id)
  }
  return { updated: p.ids.length }
}
const memoryForget: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('UPDATE agent_memories SET deleted_at=?,updated_at=? WHERE id=?').run(
    stamp(),
    stamp(),
    p.id,
  )
  return memory(db, p.id)
}
const memoryRestore: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('UPDATE agent_memories SET deleted_at=NULL,updated_at=? WHERE id=?').run(stamp(), p.id)
  return memory(db, p.id)
}
const memoryPurge: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('DELETE FROM agent_memories WHERE id=?').run(p.id)
  return { deleted: true }
}

const commentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        task_id: z.string(),
        content: z.string().min(1),
        attachment_refs: z.array(z.string()).optional(),
        workflow_action: z.string().optional(),
        author_type: z.string().optional(),
        author_id: z.string().nullable().optional(),
        author_task_id: z.string().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.task_id)) nf('task', p.task_id)
  const a = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, a)
  const refs = extractRefs(p.content)
  if (JSON.stringify([...refs].sort()) !== JSON.stringify([...(p.attachment_refs ?? [])].sort()))
    throw new RpcError('AttachmentReferenceMismatch', 'Attachment references differ')
  for (const ref of refs) {
    const at = db.prepare('SELECT * FROM attachments WHERE content_ref=?').get(ref) as
      | Record<string, unknown>
      | undefined
    if (!at || at.task_id !== p.task_id || at.status !== 'ready')
      throw new RpcError('AttachmentNotReady', 'Attachment is not ready', { content_ref: ref })
  }
  const tx = db.transaction(() => {
    if (p.workflow_action) return applyWorkflow(db, p.task_id, p.workflow_action, p.content, a)
    return append(db, {
      taskId: p.task_id,
      type: 'comment',
      payload: { content: p.content },
      author: a,
    })
  })
  const eventId = tx()
  for (const ref of refs)
    db.prepare(
      "UPDATE attachments SET owner_kind='comment',owner_id=?,updated_at=? WHERE content_ref=?",
    ).run(String(eventId), stamp(), ref)
  return { event_id: eventId }
}
const commentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({ task_id: z.string(), after_event_id: z.number().int().min(0).optional() }),
    raw,
  )
  return {
    comments: (
      sql(ctx)
        .prepare(
          "SELECT * FROM task_events WHERE task_id=? AND type='comment' AND id>? ORDER BY id",
        )
        .all(p.task_id, p.after_event_id ?? 0) as Record<string, unknown>[]
    ).map((r) => ({ ...r, ...JSON.parse(r.payload as string), payload: undefined })),
  }
}
const workflow: Record<
  string,
  { from: string[]; to: string; actor: 'human' | 'executor' | 'reviewer' | 'human-or-reviewer' }
> = {
  propose: { from: ['discussing', 'proposed'], to: 'proposed', actor: 'reviewer' },
  'approve-proposal': { from: ['proposed'], to: 'developing', actor: 'human' },
  'request-review': { from: ['developing'], to: 'reviewing', actor: 'executor' },
  'request-changes': { from: ['reviewing'], to: 'developing', actor: 'reviewer' },
  'approve-for-acceptance': {
    from: ['reviewing', 'acceptance'],
    to: 'acceptance',
    actor: 'reviewer',
  },
  reject: { from: ['acceptance'], to: 'developing', actor: 'human-or-reviewer' },
  accept: { from: ['acceptance'], to: 'done', actor: 'human' },
  rediscuss: {
    from: ['proposed', 'developing', 'reviewing', 'acceptance', 'done'],
    to: 'discussing',
    actor: 'human-or-reviewer',
  },
  end: {
    from: ['discussing', 'proposed', 'developing', 'reviewing', 'acceptance'],
    to: 'done',
    actor: 'human',
  },
}
function applyWorkflow(
  db: Database.Database,
  taskId: string,
  action: string,
  content: string,
  a: Author,
) {
  const t = get(db, 'tasks', taskId) as Record<string, unknown>
  const rule = workflow[action]
  if (!rule?.from.includes(t.workflow_stage as string))
    throw new RpcError('InvalidWorkflowTransition', 'Invalid workflow transition')
  const ok =
    a.type === 'human'
      ? ['human', 'human-or-reviewer'].includes(rule.actor)
      : rule.actor === 'executor'
        ? a.id === t.executor_agent_id
        : rule.actor === 'reviewer' || rule.actor === 'human-or-reviewer'
          ? a.id === t.reviewer_agent_id
          : false
  if (!ok) throw new RpcError('PermissionDenied', 'Workflow permission denied')
  db.prepare('UPDATE tasks SET workflow_stage=? WHERE id=?').run(rule.to, taskId)
  return append(db, {
    taskId,
    type: 'workflow_action',
    payload: { workflow_action: action, old_stage: t.workflow_stage, new_stage: rule.to, content },
    author: a,
  })
}

const taskUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        id: z.string(),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        is_recurring: z.boolean().optional(),
        recurrence_rule: z.string().nullable().optional(),
        dtstart: z.number().int().nullable().optional(),
        recurring_agent_ids: z.array(z.string()).optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  const t = get(db, 'tasks', p.id)
  if (!t) nf('task', p.id)
  if (p.recurrence_rule) {
    try {
      RRule.fromString(p.recurrence_rule)
    } catch {
      throw new RpcError('InvalidParams', 'Invalid RRULE')
    }
  }
  const keys = ['title', 'description', 'recurrence_rule', 'dtstart'] as const,
    sets: string[] = [],
    vals: unknown[] = []
  for (const k of keys)
    if (p[k] !== undefined) {
      sets.push(`${k}=?`)
      vals.push(p[k])
    }
  if (p.is_recurring !== undefined) {
    sets.push('is_recurring=?')
    vals.push(p.is_recurring ? 1 : 0)
  }
  if (p.recurring_agent_ids) {
    sets.push('recurring_agent_ids=?')
    vals.push(JSON.stringify([...new Set(p.recurring_agent_ids)]))
  }
  sets.push('updated_at=?')
  vals.push(stamp(), p.id)
  db.prepare(`UPDATE tasks SET ${sets.join(',')} WHERE id=?`).run(...vals)
  return task(get(db, 'tasks', p.id) as Record<string, unknown>)
}
const taskAuto: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), enabled: z.boolean() }), raw),
    db = sql(ctx)
  if (!get(db, 'tasks', p.id)) nf('task', p.id)
  db.prepare(
    'UPDATE tasks SET auto_follow_up_enabled=?,auto_follow_up_last_activity_at=?,updated_at=? WHERE id=?',
  ).run(p.enabled ? 1 : 0, stamp(), stamp(), p.id)
  return task(get(db, 'tasks', p.id) as Record<string, unknown>)
}
const taskLifecycle =
  (kind: 'close' | 'reopen'): RpcHandler =>
  async (ctx, raw) => {
    const p = parse(strict({ id: z.string() }), raw),
      db = sql(ctx)
    if (!get(db, 'tasks', p.id)) nf('task', p.id)
    const a = resolveRequestAuthor(ctx)
    ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, a)
    db.transaction(() => {
      const at = stamp()
      db.prepare('UPDATE tasks SET status=?,closed_at=?,updated_at=? WHERE id=?').run(
        kind === 'close' ? 'closed' : 'open',
        kind === 'close' ? at : null,
        at,
        p.id,
      )
      append(db, {
        taskId: p.id,
        type: kind === 'close' ? 'task_closed' : 'task_reopened',
        payload: {},
        author: a,
        at,
      })
    })()
    return task(get(db, 'tasks', p.id) as Record<string, unknown>)
  }
const taskLink: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), related_id: z.string() }), raw),
    db = sql(ctx)
  for (const id of [p.id, p.related_id]) if (!get(db, 'tasks', id)) nf('task', id)
  db.transaction(() => {
    for (const [a, b] of [
      [p.id, p.related_id],
      [p.related_id, p.id],
    ] as Array<[string, string]>) {
      const t = get(db, 'tasks', a) as Record<string, unknown>
      const links = arr(t.related_ids)
      if (!links.includes(b)) {
        links.push(b)
        db.prepare('UPDATE tasks SET related_ids=? WHERE id=?').run(JSON.stringify(links), a)
        append(db, {
          taskId: a,
          type: 'tasks_linked',
          payload: { related_task_id: b },
          author: { type: 'system', id: null, taskId: null },
        })
      }
    }
  })()
  return { linked: true }
}
const taskTrigger: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx),
    t = get(db, 'tasks', p.id)
  if (!t) nf('task', p.id)
  if (!t.is_recurring) throw new RpcError('InvalidParams', 'Task is not recurring')
  const a = resolveRequestAuthor(ctx)
  append(db, { taskId: p.id, type: 'task_triggered', payload: {}, author: a })
  db.prepare('UPDATE tasks SET last_triggered_at=?,updated_at=? WHERE id=?').run(
    stamp(),
    stamp(),
    p.id,
  )
  return task(get(db, 'tasks', p.id) as Record<string, unknown>)
}

export interface BinaryResult {
  kind: 'binary'
  bytes: Buffer
  filename: string
  mediaType: string
}
export function isBinaryResult(v: unknown): v is BinaryResult {
  return Boolean(v && typeof v === 'object' && (v as { kind?: string }).kind === 'binary')
}
function visitMarkdown(node: Nodes, callback: (node: Nodes) => void): void {
  callback(node)
  if ('children' in node) for (const child of node.children) visitMarkdown(child, callback)
}
function extractRefs(markdown: string): Set<string> {
  const out = new Set<string>()
  visitMarkdown(fromMarkdown(markdown), (node) => {
    if ((node.type === 'link' || node.type === 'image') && node.url.startsWith('attachment://'))
      out.add(node.url.slice('attachment://'.length))
  })
  return out
}
function rewriteRefs(markdown: string, refs: ReadonlyMap<string, string>): string {
  const replacements: Array<{ start: number; end: number; value: string }> = []
  visitMarkdown(fromMarkdown(markdown), (node) => {
    if ((node.type !== 'link' && node.type !== 'image') || !node.position) return
    const oldRef = node.url.startsWith('attachment://')
      ? node.url.slice('attachment://'.length)
      : null
    const newRef = oldRef ? refs.get(oldRef) : undefined
    if (!newRef) return
    const start = node.position.start.offset
    const end = node.position.end.offset
    if (start === undefined || end === undefined) throw new Error('MarkdownPositionUnavailable')
    const source = markdown.slice(start, end)
    const oldUrl = `attachment://${oldRef}`
    const relative = source.indexOf(oldUrl)
    if (relative < 0) throw new Error('MarkdownAttachmentUrlUnavailable')
    replacements.push({
      start: start + relative,
      end: start + relative + oldUrl.length,
      value: `attachment://${newRef}`,
    })
  })
  let result = markdown
  for (const replacement of replacements.sort((a, b) => b.start - a.start))
    result = result.slice(0, replacement.start) + replacement.value + result.slice(replacement.end)
  return result
}
const attachmentUpload: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        task_id: z.string(),
        filename: z.string().min(1),
        media_type: z.string().min(1),
        bytes: z.instanceof(Uint8Array),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.task_id)) nf('task', p.task_id)
  const aid = uuid('attachment'),
    ref = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}/${randomUUID()}${p.filename.includes('.') ? `.${p.filename.split('.').pop()}` : ''}`,
    final = join(ctx.deps.attachmentDir, ref),
    tmp = `${final}.tmp`
  mkdirSync(dirname(final), { recursive: true })
  try {
    writeFileSync(tmp, p.bytes)
    renameSync(tmp, final)
    const t = stamp()
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      aid,
      p.task_id,
      'task',
      p.task_id,
      p.filename,
      p.media_type,
      p.bytes.byteLength,
      ref,
      'ready',
      t,
      t,
    )
  } catch (e) {
    rmSync(tmp, { force: true })
    rmSync(final, { force: true })
    throw e
  }
  return get(db, 'attachments', aid)
}
const attachmentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    r = get(sql(ctx), 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  return r
}
const attachmentDownload: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().optional(), ref: z.string().optional() }), raw)
  if (!p.id && !p.ref) throw new RpcError('InvalidParams', 'id or ref required')
  const r = (
    p.id
      ? get(sql(ctx), 'attachments', p.id)
      : sql(ctx)
          .prepare('SELECT * FROM attachments WHERE content_ref=?')
          .get((p.ref ?? '').replace(/^attachment:\/\//, ''))
  ) as Record<string, unknown> | undefined
  if (!r) nf('attachment', p.id ?? (p.ref as string))
  if (r.status !== 'ready') throw new RpcError('AttachmentNotReady', 'Attachment not ready')
  let bytes: Buffer
  try {
    bytes = readFileSync(join(ctx.deps.attachmentDir, r.content_ref as string))
  } catch {
    throw new RpcError('AttachmentNotReady', 'Attachment bytes missing')
  }
  return {
    kind: 'binary',
    bytes,
    filename: r.filename as string,
    mediaType: r.media_type as string,
  } satisfies BinaryResult
}
const attachmentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx),
    r = get(db, 'attachments', p.id)
  if (!r) nf('attachment', p.id)
  const used = (
    db
      .prepare("SELECT payload FROM task_events WHERE type IN ('comment','workflow_action')")
      .all() as Array<{ payload: string }>
  ).some((x) => extractRefs(JSON.parse(x.payload).content ?? '').has(r.content_ref as string))
  if (used) throw new RpcError('ObjectInUse', 'Attachment is referenced')
  rmSync(join(ctx.deps.attachmentDir, r.content_ref as string), { force: true })
  db.prepare('DELETE FROM attachments WHERE id=?').run(p.id)
  return { deleted: true }
}

const taskCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), target_repo_id: z.string() }), raw),
    db = sql(ctx),
    source = get(db, 'tasks', p.id)
  if (!source) nf('task', p.id)
  if (!get(db, 'repos', p.target_repo_id)) nf('repo', p.target_repo_id)
  if (source.repo_id === p.target_repo_id)
    throw new RpcError('InvalidParams', 'Target Repo must differ from source Repo')
  if (source.is_recurring) throw new RpcError('InvalidParams', 'Recurring Task cannot be copied')
  if (db.prepare("SELECT 1 FROM sessions WHERE task_id=? AND desired_state='active'").get(p.id))
    throw new RpcError('ObjectInUse', 'Task has active Session')
  const comments = db
    .prepare("SELECT * FROM task_events WHERE task_id=? AND type='comment' ORDER BY id")
    .all(p.id) as Record<string, unknown>[]
  const newId = uuid('task'),
    newRefs = new Map<string, string>(),
    createdFiles: string[] = []
  try {
    for (const event of comments) {
      const content = (JSON.parse(event.payload as string) as { content: string }).content
      for (const ref of extractRefs(content)) {
        if (newRefs.has(ref)) continue
        const at = db
          .prepare("SELECT * FROM attachments WHERE task_id=? AND content_ref=? AND status='ready'")
          .get(p.id, ref) as Record<string, unknown> | undefined
        if (!at) throw new RpcError('AttachmentNotReady', 'Copied attachment is not ready')
        const newRef = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}/${randomUUID()}.${String(at.filename).split('.').pop()}`
        const target = join(ctx.deps.attachmentDir, newRef)
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(join(ctx.deps.attachmentDir, ref), target)
        createdFiles.push(target)
        newRefs.set(ref, newRef)
      }
    }
    const result = db.transaction(() => {
      const num = (
          db
            .prepare('SELECT COALESCE(MAX(num),0)+1 n FROM tasks WHERE repo_id=?')
            .get(p.target_repo_id) as { n: number }
        ).n,
        t = stamp()
      db.prepare(
        `INSERT INTO tasks(id,num,repo_id,title,description,status,created_at,updated_at) VALUES(?,?,?,?,?,'open',?,?)`,
      ).run(newId, num, p.target_repo_id, source.title, source.description, t, t)
      append(db, {
        taskId: newId,
        type: 'task_created',
        payload: { title: source.title, repo_id: p.target_repo_id },
        author: resolveRequestAuthor(ctx),
      })
      for (const [oldRef, newRef] of newRefs) {
        const at = db
          .prepare('SELECT * FROM attachments WHERE content_ref=?')
          .get(oldRef) as Record<string, unknown>
        db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
          uuid('attachment'),
          newId,
          'task',
          newId,
          at.filename,
          at.media_type,
          at.size_bytes,
          newRef,
          'ready',
          t,
          t,
        )
      }
      for (const e of comments) {
        let content = (JSON.parse(e.payload as string) as { content: string }).content
        content = rewriteRefs(content, newRefs)
        append(db, {
          taskId: newId,
          type: 'comment',
          payload: { content },
          author: {
            type: e.author_type as Author['type'],
            id: e.author_id as string | null,
            taskId: e.author_task_id as string | null,
          },
          at: Math.min(e.created_at as number, t - 1),
        })
      }
      db.prepare("UPDATE tasks SET status='closed',closed_at=?,updated_at=? WHERE id=?").run(
        t,
        t,
        p.id,
      )
      append(db, {
        taskId: p.id,
        type: 'task_closed',
        payload: {},
        author: { type: 'system', id: null, taskId: null },
      })
      append(db, {
        taskId: newId,
        type: 'comment',
        payload: {
          content: `此任务从 ${source.repo_id} 复制过来 → [#${p.id}](mention://task/${p.id})`,
        },
        author: { type: 'system', id: null, taskId: null },
      })
      append(db, {
        taskId: p.id,
        type: 'comment',
        payload: {
          content: `此任务已复制到 ${p.target_repo_id} → [#${newId}](mention://task/${newId})`,
        },
        author: { type: 'system', id: null, taskId: null },
      })
      for (const [a, b] of [
        [p.id, newId],
        [newId, p.id],
      ] as Array<[string, string]>) {
        const row = get(db, 'tasks', a) as Record<string, unknown>
        const links = arr(row.related_ids)
        links.push(b)
        db.prepare('UPDATE tasks SET related_ids=? WHERE id=?').run(JSON.stringify(links), a)
        append(db, {
          taskId: a,
          type: 'tasks_linked',
          payload: { related_task_id: b },
          author: { type: 'system', id: null, taskId: null },
        })
      }
      return task(get(db, 'tasks', newId) as Record<string, unknown>)
    })
    return result()
  } catch (e) {
    for (const f of createdFiles) rmSync(f, { force: true })
    throw e
  }
}

export function registerExtraRoutes(register: (m: string, h: RpcHandler) => void) {
  for (const [m, h] of Object.entries({
    'credential/create': credentialCreate,
    'credential/list': credentialList,
    'credential/get': credentialGet,
    'credential/update': credentialUpdate,
    'credential/delete': credentialDelete,
    'model-provider/create': providerCreate,
    'model-provider/list': providerList,
    'model-provider/get': providerGet,
    'model-provider/update': providerUpdate,
    'model-provider/delete': providerDelete,
    'collection/create': collectionCreate,
    'collection/list': collectionList,
    'collection/get': collectionGet,
    'collection/update': collectionUpdate,
    'collection/delete': collectionDelete,
    'memory/list': memoryList,
    'memory/add': memoryAdd,
    'memory/edit': memoryEdit,
    'memory/reinforce': memoryReinforce,
    'memory/forget': memoryForget,
    'memory/restore': memoryRestore,
    'memory/purge': memoryPurge,
    'comment/create': commentCreate,
    'comment/list': commentList,
    'task/update': taskUpdate,
    'task/updateAutoFollowUp': taskAuto,
    'task/close': taskLifecycle('close'),
    'task/reopen': taskLifecycle('reopen'),
    'task/link': taskLink,
    'task/trigger': taskTrigger,
    'task/copy': taskCopy,
    'attachment/upload': attachmentUpload,
    'attachment/get': attachmentGet,
    'attachment/download': attachmentDownload,
    'attachment/delete': attachmentDelete,
  }))
    register(m, h)
}
