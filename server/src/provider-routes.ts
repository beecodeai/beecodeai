import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import {
  getRow as get,
  IdSchema,
  NameSchema,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { agents, modelProviders } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'

function sanitizeEnv(env: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(env)
      .filter(([key]) => key.trim().length > 0)
      .map(([key, value]) => [key, value.trim()]),
  )
}

async function providerDetail(db: ReturnType<typeof sql>, id: number) {
  const provider = await get(db, 'modelProviders', id)
  if (!provider) nf('modelProvider', id)
  return provider
}

const providerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      name: NameSchema,
      env: z.record(z.string(), z.string()).optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  const time = stamp()
  try {
    const [created] = await sql(ctx)
      .insert(modelProviders)
      .values({
        name: p.name,
        env: sanitizeEnv(p.env ?? {}),
        order: p.order ?? null,
        createdAt: time,
        updatedAt: time,
      })
      .returning()
    if (!created) throw new Error('Provider insert returned no row')
    return created
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const providerList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  return {
    items: await sql(ctx)
      .select()
      .from(modelProviders)
      .orderBy(
        isNull(modelProviders.order),
        asc(modelProviders.order),
        asc(modelProviders.name),
        asc(modelProviders.id),
      ),
  }
}

const providerGet: RpcHandler = async (ctx, raw) =>
  providerDetail(sql(ctx), parse(z.object({ id: IdSchema }), raw).id)

const providerUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: NameSchema.optional(),
      env: z.record(z.string(), z.string()).optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  const db = sql(ctx)
  if (!(await get(db, 'modelProviders', p.id))) nf('modelProvider', p.id)
  if (p.name === undefined && p.env === undefined && p.order === undefined)
    throw new RpcError('InvalidParams', 'Empty request body')
  try {
    const [updated] = await db
      .update(modelProviders)
      .set({
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.env !== undefined ? { env: sanitizeEnv(p.env) } : {}),
        ...(p.order !== undefined ? { order: p.order } : {}),
        updatedAt: stamp(),
      })
      .where(eq(modelProviders.id, p.id))
      .returning()
    return updated ?? nf('modelProvider', p.id)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const providerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const db = sql(ctx)
  if (!(await get(db, 'modelProviders', p.id))) nf('modelProvider', p.id)
  const [used] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.providerId, p.id), isNull(agents.deletedAt)))
    .limit(1)
  if (used) throw new RpcError('ObjectInUse', 'Provider is in use')
  await db.delete(modelProviders).where(eq(modelProviders.id, p.id))
  return { deleted: true }
}

export function registerProviderRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'modelProvider/create': providerCreate,
    'modelProvider/list': providerList,
    'modelProvider/get': providerGet,
    'modelProvider/update': providerUpdate,
    'modelProvider/delete': providerDelete,
  }))
    register(method, handler)
}
