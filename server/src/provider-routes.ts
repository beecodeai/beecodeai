import type Database from 'better-sqlite3'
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
import { RpcError, type RpcHandler } from './rpc.js'
import { mapSqliteError } from './sqlite-errors.js'

function sanitizeEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.trim()]))
}
function providerDto(provider: Record<string, unknown>) {
  return {
    id: Number(provider.id),
    name: String(provider.name),
    env: JSON.parse(String(provider.env)),
    order: provider.order === null ? null : Number(provider.order),
    createdAt: Number(provider.createdAt),
    updatedAt: Number(provider.updatedAt),
  }
}
function providerDetail(db: Database.Database, id: number) {
  const provider = get(db, 'modelProviders', id)
  if (!provider) nf('modelProvider', id)
  return providerDto(provider)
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
  const db = sql(ctx)
  const time = stamp()
  try {
    const result = db
      .prepare('INSERT INTO modelProviders(name,env,"order",createdAt,updatedAt) VALUES(?,?,?,?,?)')
      .run(p.name, JSON.stringify(p.env ? sanitizeEnv(p.env) : {}), p.order ?? null, time, time)
    return providerDetail(db, Number(result.lastInsertRowid))
  } catch (error) {
    throw mapSqliteError(error)
  }
}
const providerList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const db = sql(ctx)
  const rows = db
    .prepare('SELECT id FROM modelProviders ORDER BY "order" IS NULL,"order",name,id')
    .all() as Array<{ id: number }>
  return { items: rows.map((row) => providerDetail(db, row.id)) }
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
  if (!get(db, 'modelProviders', p.id)) nf('modelProvider', p.id)
  const sets: string[] = []
  const values: unknown[] = []
  if (p.name !== undefined) {
    sets.push('name=?')
    values.push(p.name)
  }
  if (p.env !== undefined) {
    sets.push('env=?')
    values.push(JSON.stringify(sanitizeEnv(p.env)))
  }
  if (p.order !== undefined) {
    sets.push('"order"=?')
    values.push(p.order)
  }
  if (!sets.length) throw new RpcError('InvalidParams', 'Empty request body')
  sets.push('updatedAt=?')
  values.push(stamp(), p.id)
  try {
    db.prepare(`UPDATE modelProviders SET ${sets.join(',')} WHERE id=?`).run(...values)
  } catch (error) {
    throw mapSqliteError(error)
  }
  return providerDetail(db, p.id)
}
const providerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const db = sql(ctx)
  if (!get(db, 'modelProviders', p.id)) nf('modelProvider', p.id)
  if (db.prepare('SELECT 1 FROM agents WHERE providerId=? LIMIT 1').get(p.id))
    throw new RpcError('ObjectInUse', 'Provider is in use')
  db.prepare('DELETE FROM modelProviders WHERE id=?').run(p.id)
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
