import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { AGENT_RUNTIME_TYPES } from './schemas/runtime-types.js'
import { mapSqliteError } from './sqlite-errors.js'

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
    throw mapSqliteError(e)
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

export function registerAgentRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'agent/create': agentCreate,
    'agent/list': agentList,
    'agent/get': agentGet,
    'agent/update': agentUpdate,
    'agent/delete': agentDelete,
    'agent/copy': agentCopy,
  }))
    register(method, handler)
}
