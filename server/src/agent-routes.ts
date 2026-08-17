import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  IdSchema,
  NameSchema,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { AGENT_RUNTIME_TYPES } from './schemas/runtime-types.js'
import { mapSqliteError } from './sqlite-errors.js'

const NullableIdSchema = IdSchema.nullable()
const agentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      name: NameSchema,
      computerId: IdSchema,
      description: z.string().optional(),
      providerId: NullableIdSchema.optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES),
      builtinModel: z.string().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  assertComputer(sqlite, p.computerId)
  if (p.providerId && !getRow(sqlite, 'modelProviders', p.providerId))
    objectNotFound('modelProvider', p.providerId)
  const time = now()
  try {
    const result = sqlite
      .prepare(
        'INSERT INTO agents(computerId,name,description,providerId,runtimeType,builtinModel,"order",createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        p.computerId,
        p.name,
        p.description ?? '',
        p.providerId ?? null,
        p.runtimeType,
        p.builtinModel ?? '',
        p.order ?? null,
        time,
        time,
      )
    return getRow(sqlite, 'agents', Number(result.lastInsertRowid))
  } catch (error) {
    throw mapSqliteError(error)
  }
}
const agentList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  return {
    items: db(ctx).prepare('SELECT * FROM agents ORDER BY "order" IS NULL,"order",name,id').all(),
  }
}
const agentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  return getRow(db(ctx), 'agents', p.id) ?? objectNotFound('agent', p.id)
}
const agentUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      computerId: IdSchema.optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES).optional(),
      name: NameSchema.optional(),
      description: z.string().optional(),
      providerId: NullableIdSchema.optional(),
      builtinModel: z.string().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  if (p.computerId !== undefined || p.runtimeType !== undefined)
    throw new RpcError('ImmutableField', 'Agent identity is immutable', {
      fields: ['computerId', 'runtimeType'],
    })
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'agents', p.id)) objectNotFound('agent', p.id)
  if (p.providerId && !getRow(sqlite, 'modelProviders', p.providerId))
    objectNotFound('modelProvider', p.providerId)
  const allowed = [
    ['name', 'name'],
    ['description', 'description'],
    ['providerId', 'providerId'],
    ['builtinModel', 'builtinModel'],
    ['order', '"order"'],
  ] as const
  const sets: string[] = []
  const values: unknown[] = []
  for (const [wireKey, column] of allowed)
    if (p[wireKey] !== undefined) {
      sets.push(`${column}=?`)
      values.push(p[wireKey])
    }
  if (!sets.length) throw new RpcError('InvalidParams', 'Empty request body')
  sets.push('updatedAt=?')
  values.push(now(), p.id)
  try {
    sqlite.prepare(`UPDATE agents SET ${sets.join(',')} WHERE id=?`).run(...values)
  } catch (error) {
    throw mapSqliteError(error)
  }
  return getRow(sqlite, 'agents', p.id)
}
const agentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'agents', p.id)) objectNotFound('agent', p.id)
  const used = sqlite
    .prepare(
      `SELECT 1 FROM tasks WHERE EXISTS(SELECT 1 FROM json_each(agentIds) WHERE value=?) OR EXISTS(SELECT 1 FROM json_each(pausedAgentIds) WHERE value=?) OR executorAgentId=? OR reviewerAgentId=? OR EXISTS(SELECT 1 FROM json_each(recurringAgentIds) WHERE value=?) UNION ALL SELECT 1 FROM sessions WHERE agentId=? UNION ALL SELECT 1 FROM memories WHERE agentId=? OR createdAgentId=? LIMIT 1`,
    )
    .get(p.id, p.id, p.id, p.id, p.id, p.id, p.id, p.id)
  if (used)
    throw new RpcError('ObjectInUse', 'Agent is in use', { objectType: 'agent', objectId: p.id })
  sqlite.prepare('DELETE FROM agents WHERE id=?').run(p.id)
  return { deleted: true }
}
const agentCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, name: NameSchema, computerId: IdSchema }), raw)
  const source = getRow(db(ctx), 'agents', p.id)
  if (!source) objectNotFound('agent', p.id)
  return agentCreate(ctx, {
    name: p.name,
    computerId: p.computerId,
    description: source.description,
    providerId: source.providerId,
    runtimeType: source.runtimeType,
    builtinModel: source.builtinModel,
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
