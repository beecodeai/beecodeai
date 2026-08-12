import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { ensureRequestAuthorNotSpoofed, resolveRequestAuthor } from './business-extra.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { AGENT_RUNTIME_TYPES } from './schemas/runtime-types.js'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success)
    throw new RpcError('InvalidParams', result.error.issues[0]?.message ?? 'Invalid params')
  return result.data
}
function objectNotFound(type: string, id: string): never {
  throw new RpcError('ObjectNotFound', `${type} not found`, { object_type: type, object_id: id })
}
function db(ctx: Parameters<RpcHandler>[0]): Database.Database {
  return ctx.deps.db.sqlite
}
function now(): number {
  return Date.now()
}
function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}
function jsonArray(value: unknown): string[] {
  if (typeof value !== 'string') throw new Error('InvalidCanonicalJson')
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string'))
    throw new Error('InvalidCanonicalJson')
  return parsed
}
function taskRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    agent_ids: jsonArray(row.agent_ids),
    paused_agent_ids: jsonArray(row.paused_agent_ids),
    related_ids: jsonArray(row.related_ids),
    recurring_agent_ids: jsonArray(row.recurring_agent_ids),
    credential_ids: jsonArray(row.credential_ids),
    referenced_repo_ids: jsonArray(row.referenced_repo_ids),
    is_recurring: Boolean(row.is_recurring),
    privileged_mode: Boolean(row.privileged_mode),
    auto_follow_up_enabled: Boolean(row.auto_follow_up_enabled),
  }
}
function getRow(
  sqlite: Database.Database,
  table: string,
  rowId: string,
): Record<string, unknown> | undefined {
  return sqlite.prepare(`SELECT * FROM ${table} WHERE id=?`).get(rowId) as
    | Record<string, unknown>
    | undefined
}
function assertComputer(sqlite: Database.Database, computerId: string): Record<string, unknown> {
  const computer = getRow(sqlite, 'computers', computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: computerId })
  if (computer.deleted_at !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computer_id: computerId })
  return computer
}
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
function installCommand(publicUrl: string, computerId: string): string {
  return `curl -fsSL ${shellQuote(`${publicUrl}/install-daemon.sh`)} | sh -s -- --server-url ${shellQuote(publicUrl)} --computer-id ${shellQuote(computerId)}`
}
function mapConstraint(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  if (/UNIQUE|PRIMARY KEY/.test(message))
    throw new RpcError('ObjectAlreadyExists', 'Object already exists')
  throw error
}

const computerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ display_name: z.string().trim().min(1) }), raw)
  const computerId = id('computer')
  const time = now()
  db(ctx)
    .prepare(
      'INSERT INTO computers(id,display_name,daemon_endpoint,deleted_at,created_at,updated_at) VALUES(?,?,NULL,NULL,?,?)',
    )
    .run(computerId, p.display_name, time, time)
  return {
    computer_id: computerId,
    install_command: installCommand(ctx.deps.publicUrl, computerId),
  }
}
const computerList: RpcHandler = async (ctx, raw) => {
  parse(strict({ include_deleted: z.boolean().optional() }), raw)
  const include = (raw as { include_deleted?: boolean }).include_deleted
  return {
    computers: db(ctx)
      .prepare(
        `SELECT * FROM computers ${include ? '' : 'WHERE deleted_at IS NULL'} ORDER BY created_at,id`,
      )
      .all(),
  }
}
const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1) }), raw)
  const row = getRow(db(ctx), 'computers', p.id)
  if (!row) throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: p.id })
  return row
}
const computerRename: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1), display_name: z.string().trim().min(1) }), raw)
  const result = db(ctx)
    .prepare('UPDATE computers SET display_name=?,updated_at=? WHERE id=?')
    .run(p.display_name, now(), p.id)
  if (!result.changes)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: p.id })
  return getRow(db(ctx), 'computers', p.id)
}
const computerInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1) }), raw)
  assertComputer(db(ctx), p.id)
  return { computer_id: p.id, install_command: installCommand(ctx.deps.publicUrl, p.id) }
}

const agentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
      computer_id: z.string(),
      display_name: z.string().optional(),
      description: z.string().optional(),
      provider_id: z.string().nullable().optional(),
      runtime_type: z.enum(AGENT_RUNTIME_TYPES),
      builtin_model: z.string().optional(),
      message_delivery_script: z.string().nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  assertComputer(sqlite, p.computer_id)
  if (p.provider_id && !getRow(sqlite, 'model_providers', p.provider_id))
    objectNotFound('model_provider', p.provider_id)
  const t = now()
  try {
    sqlite
      .prepare('INSERT INTO agents VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        p.id,
        p.computer_id,
        p.display_name ?? '',
        p.description ?? '',
        p.provider_id ?? null,
        p.runtime_type,
        p.builtin_model ?? '',
        p.message_delivery_script ?? null,
        p.order ?? null,
        t,
        t,
      )
  } catch (e) {
    mapConstraint(e)
  }
  return getRow(sqlite, 'agents', p.id)
}
const agentList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    agents: db(ctx).prepare('SELECT * FROM agents ORDER BY "order" IS NULL,"order",id').all(),
  }
}
const agentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  return getRow(db(ctx), 'agents', p.id) ?? objectNotFound('agent', p.id)
}
const agentUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      computer_id: z.string().optional(),
      runtime_type: z.enum(AGENT_RUNTIME_TYPES).optional(),
      display_name: z.string().optional(),
      description: z.string().optional(),
      provider_id: z.string().nullable().optional(),
      builtin_model: z.string().optional(),
      message_delivery_script: z.string().nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  if (p.computer_id !== undefined || p.runtime_type !== undefined)
    throw new RpcError('ImmutableField', 'Agent identity is immutable', {
      fields: ['computer_id', 'runtime_type'],
    })
  const sqlite = db(ctx)
  const old = getRow(sqlite, 'agents', p.id)
  if (!old) objectNotFound('agent', p.id)
  if (p.provider_id && !getRow(sqlite, 'model_providers', p.provider_id))
    objectNotFound('model_provider', p.provider_id)
  const allowed = [
    'display_name',
    'description',
    'provider_id',
    'builtin_model',
    'message_delivery_script',
    'order',
  ] as const
  const sets: string[] = []
  const values: unknown[] = []
  for (const key of allowed)
    if (p[key] !== undefined) {
      sets.push(`${key}=?`)
      values.push(p[key])
    }
  if (sets.length) {
    sets.push('updated_at=?')
    values.push(now(), p.id)
    sqlite.prepare(`UPDATE agents SET ${sets.join(',')} WHERE id=?`).run(...values)
  }
  return getRow(sqlite, 'agents', p.id)
}
const agentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'agents', p.id)) objectNotFound('agent', p.id)
  const used = sqlite
    .prepare(
      `SELECT 1 FROM tasks WHERE EXISTS(SELECT 1 FROM json_each(agent_ids) WHERE value=?) OR EXISTS(SELECT 1 FROM json_each(paused_agent_ids) WHERE value=?) OR executor_agent_id=? OR reviewer_agent_id=? OR EXISTS(SELECT 1 FROM json_each(recurring_agent_ids) WHERE value=?) UNION ALL SELECT 1 FROM sessions WHERE agent_id=? UNION ALL SELECT 1 FROM agent_memories WHERE agent_id=? LIMIT 1`,
    )
    .get(p.id, p.id, p.id, p.id, p.id, p.id, p.id)
  if (used)
    throw new RpcError('ObjectInUse', 'Agent is in use', { object_type: 'agent', object_id: p.id })
  sqlite.prepare('DELETE FROM agents WHERE id=?').run(p.id)
  return { deleted: true }
}
const agentCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      new_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
      computer_id: z.string(),
    }),
    raw,
  )
  const source = getRow(db(ctx), 'agents', p.id)
  if (!source) objectNotFound('agent', p.id)
  return agentCreate(ctx, {
    id: p.new_id,
    computer_id: p.computer_id,
    display_name: source.display_name,
    description: source.description,
    provider_id: source.provider_id,
    runtime_type: source.runtime_type,
    builtin_model: source.builtin_model,
    message_delivery_script: source.message_delivery_script,
    order: source.order,
  })
}

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
      repo_type: z.enum(['git', 'local_path']),
      computer_id: z.string().nullable().optional(),
      git_url: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      local_path: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allow_init_script: z.boolean().optional(),
      init_sh: z.string().nullable().optional(),
      workdir_cache_json: z.string().nullable().optional(),
      credential_ids: z.array(z.string()).optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  if (p.repo_type === 'git') {
    if (!p.git_url || p.computer_id || p.local_path)
      throw new RpcError(
        'InvalidParams',
        'Git repo requires git_url and forbids computer_id/local_path',
      )
  } else {
    if (
      !p.computer_id ||
      !p.local_path ||
      (!isAbsolute(p.local_path) && !p.local_path.startsWith('~/')) ||
      p.git_url
    )
      throw new RpcError(
        'InvalidParams',
        'local_path repo requires computer_id and absolute/~ path, and forbids git_url',
      )
    assertComputer(sqlite, p.computer_id)
  }
  for (const cid of new Set(p.credential_ids ?? []))
    if (!getRow(sqlite, 'credentials', cid)) objectNotFound('credential', cid)
  const t = now()
  try {
    sqlite
      .prepare('INSERT INTO repos VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        p.id,
        p.repo_type,
        p.computer_id ?? null,
        p.git_url ?? null,
        p.branch ?? null,
        p.local_path ?? null,
        p.description ?? null,
        p.subdirectory ?? null,
        p.allow_init_script ? 1 : 0,
        p.init_sh ?? null,
        p.workdir_cache_json ?? null,
        JSON.stringify([...new Set(p.credential_ids ?? [])]),
        t,
        t,
      )
  } catch (e) {
    mapConstraint(e)
  }
  return getRow(sqlite, 'repos', p.id)
}
const repoList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    repos: db(ctx)
      .prepare('SELECT * FROM repos ORDER BY id')
      .all()
      .map((value) => {
        const r = value as Record<string, unknown>
        return { ...r, credential_ids: jsonArray(r.credential_ids) }
      }),
  }
}
const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const r = getRow(db(ctx), 'repos', p.id)
  if (!r) objectNotFound('repo', p.id)
  return { ...r, credential_ids: jsonArray(r.credential_ids) }
}
const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      repo_type: z.string().optional(),
      computer_id: z.string().nullable().optional(),
      local_path: z.string().nullable().optional(),
      git_url: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allow_init_script: z.boolean().optional(),
      init_sh: z.string().nullable().optional(),
      workdir_cache_json: z.string().nullable().optional(),
      credential_ids: z.array(z.string()).optional(),
    }),
    raw,
  )
  if (p.repo_type !== undefined || p.computer_id !== undefined || p.local_path !== undefined)
    throw new RpcError('ImmutableField', 'Repo identity is immutable')
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'repos', p.id)) objectNotFound('repo', p.id)
  const keys = [
    'git_url',
    'branch',
    'description',
    'subdirectory',
    'init_sh',
    'workdir_cache_json',
  ] as const
  const sets: string[] = []
  const vals: unknown[] = []
  for (const k of keys)
    if (p[k] !== undefined) {
      sets.push(`${k}=?`)
      vals.push(p[k])
    }
  if (p.allow_init_script !== undefined) {
    sets.push('allow_init_script=?')
    vals.push(p.allow_init_script ? 1 : 0)
  }
  if (p.credential_ids !== undefined) {
    for (const cid of new Set(p.credential_ids))
      if (!getRow(sqlite, 'credentials', cid)) objectNotFound('credential', cid)
    sets.push('credential_ids=?')
    vals.push(JSON.stringify([...new Set(p.credential_ids)]))
  }
  sets.push('updated_at=?')
  vals.push(now(), p.id)
  sqlite.prepare(`UPDATE repos SET ${sets.join(',')} WHERE id=?`).run(...vals)
  return repoGet(ctx, { id: p.id })
}
const repoDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'repos', p.id)) objectNotFound('repo', p.id)
  const used = sqlite
    .prepare(
      `SELECT 1 FROM tasks WHERE repo_id=? OR EXISTS(SELECT 1 FROM json_each(referenced_repo_ids) WHERE value=?) UNION ALL SELECT 1 FROM collections WHERE EXISTS(SELECT 1 FROM json_each(repo_ids) WHERE value=?) LIMIT 1`,
    )
    .get(p.id, p.id, p.id)
  if (used)
    throw new RpcError('ObjectInUse', 'Repo is in use', { object_type: 'repo', object_id: p.id })
  sqlite.prepare('DELETE FROM repos WHERE id=?').run(p.id)
  return { deleted: true }
}

function appendEvent(
  sqlite: Database.Database,
  event: {
    task_id: string
    type: string
    author_id?: string | null
    author_type?: string
    author_task_id?: string | null
    payload: unknown
    created_at?: number
  },
): Record<string, unknown> {
  const time = event.created_at ?? now()
  const result = sqlite
    .prepare(
      'INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      event.task_id,
      event.type,
      event.author_id ?? null,
      event.author_type ?? 'human',
      event.author_task_id ?? null,
      time,
      JSON.stringify(event.payload),
    )
  sqlite
    .prepare('UPDATE tasks SET last_event_id=?,updated_at=? WHERE id=?')
    .run(Number(result.lastInsertRowid), time, event.task_id)
  return {
    id: Number(result.lastInsertRowid),
    task_id: event.task_id,
    type: event.type,
    author_id: event.author_id ?? null,
    author_type: event.author_type ?? 'human',
    author_task_id: event.author_task_id ?? null,
    created_at: time,
    ...(event.payload as object),
  }
}
const taskCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      repo_id: z.string(),
      title: z.string().trim().min(1),
      description: z.string().optional(),
      is_recurring: z.boolean().optional(),
      recurrence_rule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurring_agent_ids: z.array(z.string()).optional(),
      author_type: z.string().optional(),
      author_id: z.string().nullable().optional(),
      author_task_id: z.string().nullable().optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  const requestAuthor = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, requestAuthor)
  if (!getRow(sqlite, 'repos', p.repo_id)) objectNotFound('repo', p.repo_id)
  const taskId = id('task')
  const time = now()
  const tx = sqlite.transaction(() => {
    const num = (
      sqlite
        .prepare('SELECT COALESCE(MAX(num),0)+1 AS n FROM tasks WHERE repo_id=?')
        .get(p.repo_id) as { n: number }
    ).n
    sqlite
      .prepare(
        `INSERT INTO tasks(id,num,repo_id,title,description,status,created_at,updated_at,is_recurring,recurrence_rule,dtstart,recurring_agent_ids) VALUES(?,?,?,?,?,'open',?,?,?,?,?,?)`,
      )
      .run(
        taskId,
        num,
        p.repo_id,
        p.title,
        p.description ?? '',
        time,
        time,
        p.is_recurring ? 1 : 0,
        p.recurrence_rule ?? null,
        p.dtstart ?? null,
        JSON.stringify(p.recurring_agent_ids ?? []),
      )
    appendEvent(sqlite, {
      task_id: taskId,
      type: 'task_created',
      payload: { title: p.title, repo_id: p.repo_id },
      author_id: requestAuthor.id,
      author_type: requestAuthor.type,
      author_task_id: requestAuthor.taskId,
    })
  })
  tx()
  return taskRow(getRow(sqlite, 'tasks', taskId) as Record<string, unknown>)
}
const taskGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const r = getRow(db(ctx), 'tasks', p.id)
  if (!r) objectNotFound('task', p.id)
  return taskRow(r)
}
const taskList: RpcHandler = async (ctx, raw) => {
  parse(
    strict({ repo_id: z.string().optional(), status: z.enum(['open', 'closed']).optional() }),
    raw,
  )
  const p = raw as { repo_id?: string; status?: string }
  let q = 'SELECT * FROM tasks WHERE 1=1'
  const vals: string[] = []
  if (p.repo_id) {
    q += ' AND repo_id=?'
    vals.push(p.repo_id)
  }
  if (p.status) {
    q += ' AND status=?'
    vals.push(p.status)
  }
  return {
    tasks: db(ctx)
      .prepare(`${q} ORDER BY created_at,id`)
      .all(...vals)
      .map((r) => taskRow(r as Record<string, unknown>)),
  }
}
const taskEvents: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      task_id: z.string(),
      after_event_id: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    raw,
  )
  if (!getRow(db(ctx), 'tasks', p.task_id)) objectNotFound('task', p.task_id)
  const rows = db(ctx)
    .prepare('SELECT * FROM task_events WHERE task_id=? AND id>? ORDER BY id LIMIT ?')
    .all(p.task_id, p.after_event_id ?? 0, p.limit ?? 100) as Record<string, unknown>[]
  return {
    events: rows.map((r) => ({
      ...r,
      ...(JSON.parse(r.payload as string) as object),
      payload: undefined,
    })),
  }
}
type Change = {
  action: 'assign_agent' | 'pause_agent' | 'resume_agent' | 'remove_agent' | 'assign_role'
  agent_id?: string
  role?: 'executor' | 'reviewer'
  to_agent_id?: string
}
const updateAgents: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      changes: z
        .array(
          z
            .object({
              action: z.enum([
                'assign_agent',
                'pause_agent',
                'resume_agent',
                'remove_agent',
                'assign_role',
              ]),
              agent_id: z.string().optional(),
              role: z.enum(['executor', 'reviewer']).optional(),
              to_agent_id: z.string().optional(),
            })
            .strict(),
        )
        .min(1),
    }),
    raw,
  ) as { id: string; changes: Change[] }
  const sqlite = db(ctx)
  const requestAuthor = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, requestAuthor)
  const tx = sqlite.transaction(() => {
    const taskRaw = getRow(sqlite, 'tasks', p.id)
    if (!taskRaw) objectNotFound('task', p.id)
    const task = taskRow(taskRaw)
    const active = [...(task.agent_ids as string[])],
      paused = [...(task.paused_agent_ids as string[])]
    let executor = task.executor_agent_id as string | null,
      reviewer = task.reviewer_agent_id as string | null
    const repo = getRow(sqlite, 'repos', task.repo_id as string) as Record<string, unknown>
    for (const change of p.changes) {
      const aid = change.agent_id ?? change.to_agent_id
      if (!aid) throw new RpcError('InvalidParams', 'Agent change requires agent id')
      const agent = getRow(sqlite, 'agents', aid)
      if (!agent) objectNotFound('agent', aid)
      assertComputer(sqlite, agent.computer_id as string)
      if (repo.repo_type === 'local_path' && agent.computer_id !== repo.computer_id)
        throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
          repo_id: repo.id,
          repo_computer_id: repo.computer_id,
          agent_id: aid,
          agent_computer_id: agent.computer_id,
        })
      if (change.action === 'assign_agent') {
        if (!active.includes(aid)) active.push(aid)
        const i = paused.indexOf(aid)
        if (i >= 0) paused.splice(i, 1)
      } else if (change.action === 'pause_agent') {
        const i = active.indexOf(aid)
        if (i >= 0) active.splice(i, 1)
        if (!paused.includes(aid)) paused.push(aid)
      } else if (change.action === 'resume_agent') {
        const i = paused.indexOf(aid)
        if (i >= 0) paused.splice(i, 1)
        if (!active.includes(aid)) active.push(aid)
      } else if (change.action === 'remove_agent') {
        for (const list of [active, paused]) {
          const i = list.indexOf(aid)
          if (i >= 0) list.splice(i, 1)
        }
        if (executor === aid) executor = null
        if (reviewer === aid) reviewer = null
      } else {
        if (!active.includes(aid))
          throw new RpcError('InvalidParams', 'Role target must be active member')
        if (change.role === 'executor') executor = aid
        else reviewer = aid
      }
    }
    sqlite
      .prepare(
        'UPDATE tasks SET agent_ids=?,paused_agent_ids=?,executor_agent_id=?,reviewer_agent_id=? WHERE id=?',
      )
      .run(JSON.stringify(active), JSON.stringify(paused), executor, reviewer, p.id)
    appendEvent(sqlite, { task_id: p.id, type: 'agents_updated', payload: { changes: p.changes } })
  })
  tx()
  return taskGet(ctx, { id: p.id })
}

export function registerBusinessRoutes(
  register: (method: string, handler: RpcHandler) => void,
): void {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installCommand': computerInstall,
    'agent/create': agentCreate,
    'agent/list': agentList,
    'agent/get': agentGet,
    'agent/update': agentUpdate,
    'agent/delete': agentDelete,
    'agent/copy': agentCopy,
    'repo/create': repoCreate,
    'repo/list': repoList,
    'repo/get': repoGet,
    'repo/update': repoUpdate,
    'repo/delete': repoDelete,
    'task/create': taskCreate,
    'task/list': taskList,
    'task/get': taskGet,
    'task/getEvents': taskEvents,
    'task/updateAgents': updateAgents,
  }))
    register(method, handler)
}
