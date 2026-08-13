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
      computerId: z.string(),
      displayName: z.string().optional(),
      description: z.string().optional(),
      providerId: z.string().nullable().optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES),
      builtinModel: z.string().optional(),
      message_delivery_script: z.string().nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  assertComputer(sqlite, p.computerId)
  if (p.providerId && !getRow(sqlite, 'modelProviders', p.providerId))
    objectNotFound('modelProvider', p.providerId)
  const t = now()
  try {
    sqlite
      .prepare('INSERT INTO agents VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        p.id,
        p.computerId,
        p.displayName ?? '',
        p.description ?? '',
        p.providerId ?? null,
        p.runtimeType,
        p.builtinModel ?? '',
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
    items: db(ctx).prepare('SELECT * FROM agents ORDER BY "order" IS NULL,"order",id').all(),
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
      computerId: z.string().optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES).optional(),
      displayName: z.string().optional(),
      description: z.string().optional(),
      providerId: z.string().nullable().optional(),
      builtinModel: z.string().optional(),
      message_delivery_script: z.string().nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  if (p.computerId !== undefined || p.runtimeType !== undefined)
    throw new RpcError('ImmutableField', 'Agent identity is immutable', {
      fields: ['computerId', 'runtimeType'],
    })
  const sqlite = db(ctx)
  const old = getRow(sqlite, 'agents', p.id)
  if (!old) objectNotFound('agent', p.id)
  if (p.providerId && !getRow(sqlite, 'modelProviders', p.providerId))
    objectNotFound('modelProvider', p.providerId)
  const allowed = [
    ['displayName', 'displayName'],
    ['description', 'description'],
    ['providerId', 'providerId'],
    ['builtinModel', 'builtinModel'],
    ['message_delivery_script', 'messageDeliveryScript'],
    ['order', 'order'],
  ] as const
  const sets: string[] = []
  const values: unknown[] = []
  for (const [wireKey, column] of allowed)
    if (p[wireKey] !== undefined) {
      sets.push(`${column}=?`)
      values.push(p[wireKey])
    }
  if (sets.length) {
    sets.push('updatedAt=?')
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
      `SELECT 1 FROM tasks WHERE EXISTS(SELECT 1 FROM json_each(agentIds) WHERE value=?) OR EXISTS(SELECT 1 FROM json_each(pausedAgentIds) WHERE value=?) OR executorAgentId=? OR reviewerAgentId=? OR EXISTS(SELECT 1 FROM json_each(recurringAgentIds) WHERE value=?) UNION ALL SELECT 1 FROM sessions WHERE agentId=? UNION ALL SELECT 1 FROM agentMemories WHERE agentId=? LIMIT 1`,
    )
    .get(p.id, p.id, p.id, p.id, p.id, p.id, p.id)
  if (used)
    throw new RpcError('ObjectInUse', 'Agent is in use', { objectType: 'agent', objectId: p.id })
  sqlite.prepare('DELETE FROM agents WHERE id=?').run(p.id)
  return { deleted: true }
}
const agentCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      newId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
      computerId: z.string(),
    }),
    raw,
  )
  const source = getRow(db(ctx), 'agents', p.id)
  if (!source) objectNotFound('agent', p.id)
  return agentCreate(ctx, {
    id: p.newId,
    computerId: p.computerId,
    displayName: source.displayName,
    description: source.description,
    providerId: source.providerId,
    runtimeType: source.runtimeType,
    builtinModel: source.builtinModel,
    message_delivery_script: source.messageDeliveryScript,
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
