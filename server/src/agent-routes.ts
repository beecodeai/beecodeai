import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { softDeleteAgents } from './agent-deletion.js'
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
import { agents, memoryPools } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { AGENT_RUNTIME_TYPES } from './schemas/runtime-types.js'

const NullableIdSchema = IdSchema.nullable()

async function ordinaryAgent(orm: ReturnType<typeof db>, id: number) {
  const [row] = await orm
    .select()
    .from(agents)
    .where(and(eq(agents.id, id), isNull(agents.deletedAt)))
    .limit(1)
  return row
}

const agentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      name: NameSchema,
      computerId: IdSchema,
      memoryPoolId: IdSchema.optional(),
      description: z.string().optional(),
      providerId: NullableIdSchema.optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES),
      builtinModel: z.string().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  const time = now()
  try {
    return await orm.transaction(async (tx) => {
      await assertComputer(tx, p.computerId)
      if (p.providerId && !(await getRow(tx, 'modelProviders', p.providerId)))
        objectNotFound('modelProvider', p.providerId)
      let memoryPoolId = p.memoryPoolId
      if (memoryPoolId !== undefined) {
        const [pool] = await tx
          .select({ id: memoryPools.id })
          .from(memoryPools)
          .where(and(eq(memoryPools.id, memoryPoolId), isNull(memoryPools.deletedAt)))
          .limit(1)
          .for('share')
        if (!pool) objectNotFound('memoryPool', memoryPoolId)
      } else {
        const [pool] = await tx
          .insert(memoryPools)
          .values({ name: p.name, createdAt: time, updatedAt: time })
          .returning({ id: memoryPools.id })
        if (!pool) throw new Error('Memory Pool insert returned no row')
        memoryPoolId = pool.id
      }
      const [created] = await tx
        .insert(agents)
        .values({
          computerId: p.computerId,
          memoryPoolId,
          name: p.name,
          description: p.description ?? '',
          providerId: p.providerId ?? null,
          runtimeType: p.runtimeType,
          builtinModel: p.builtinModel ?? '',
          order: p.order ?? null,
          createdAt: time,
          updatedAt: time,
        })
        .returning()
      if (!created) throw new Error('Agent insert returned no row')
      return created
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const agentList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const rows = await db(ctx)
    .select()
    .from(agents)
    .where(isNull(agents.deletedAt))
    .orderBy(isNull(agents.order), asc(agents.order), asc(agents.name), asc(agents.id))
  return {
    items: rows,
  }
}

const agentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const row = await ordinaryAgent(db(ctx), p.id)
  return row ?? objectNotFound('agent', p.id)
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
  const orm = db(ctx)
  if (!(await ordinaryAgent(orm, p.id))) objectNotFound('agent', p.id)
  if (p.providerId && !(await getRow(orm, 'modelProviders', p.providerId)))
    objectNotFound('modelProvider', p.providerId)
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.providerId === undefined &&
    p.builtinModel === undefined &&
    p.order === undefined
  )
    throw new RpcError('InvalidParams', 'Empty request body')
  try {
    const [updated] = await orm
      .update(agents)
      .set({
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.providerId !== undefined ? { providerId: p.providerId } : {}),
        ...(p.builtinModel !== undefined ? { builtinModel: p.builtinModel } : {}),
        ...(p.order !== undefined ? { order: p.order } : {}),
        updatedAt: now(),
      })
      .where(eq(agents.id, p.id))
      .returning()
    return updated ?? objectNotFound('agent', p.id)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const agentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const result = await ctx.deps.committedChanges.transaction(db(ctx), async (tx, changes) => {
    const deleted = await softDeleteAgents(tx, [p.id], now(), changes)
    if (deleted.agentIds.length === 0) objectNotFound('agent', p.id)
    return deleted
  })
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds) ctx.deps.coordinator.enqueueSession(sessionId)
  return { deleted: true }
}

const agentCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, name: NameSchema, computerId: IdSchema }), raw)
  const source = await ordinaryAgent(db(ctx), p.id)
  if (!source) objectNotFound('agent', p.id)
  return agentCreate(ctx, {
    name: p.name,
    computerId: p.computerId,
    description: source.description,
    providerId: source.providerId,
    runtimeType: source.runtimeType,
    builtinModel: source.builtinModel,
    order: source.order,
    memoryPoolId: source.memoryPoolId,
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
