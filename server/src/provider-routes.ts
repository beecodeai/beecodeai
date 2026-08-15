import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'

function sanitizeEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    result[key] = typeof value === 'string' ? value.trim() : value
  }
  return result
}

const providerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        id: z.string(),
        env: z.record(z.string(), z.string()).optional(),
        order: z.number().int().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx),
    t = stamp()
  try {
    db.prepare('INSERT INTO modelProviders VALUES(?,?,?,?,?)').run(
      p.id,
      JSON.stringify(p.env ? sanitizeEnv(p.env) : {}),
      p.order ?? null,
      t,
      t,
    )
  } catch {
    throw new RpcError('ObjectAlreadyExists', 'Provider already exists')
  }
  return providerDetail(db, p.id)
}
function providerDto(p: Record<string, unknown>) {
  return {
    id: String(p.id),
    env: JSON.parse(String(p.env)),
    order: p.order === null ? null : Number(p.order),
    createdAt: Number(p.createdAt),
    updatedAt: Number(p.updatedAt),
  }
}
function providerDetail(db: Database.Database, id: string) {
  const p = get(db, 'modelProviders', id)
  if (!p) nf('modelProvider', id)
  return providerDto(p)
}
const providerList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const db = sql(ctx)
  const rows = db
    .prepare('SELECT id FROM modelProviders ORDER BY "order" IS NULL,"order",id')
    .all() as Array<{ id: string }>
  return { items: rows.map((row) => providerDetail(db, row.id)) }
}
const providerGet: RpcHandler = async (ctx, raw) =>
  providerDetail(sql(ctx), parse(z.object({ id: z.string() }), raw).id)
const providerUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        id: z.string(),
        env: z.record(z.string(), z.string()).optional(),
        order: z.number().int().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'modelProviders', p.id)) nf('modelProvider', p.id)
  db.prepare(
    'UPDATE modelProviders SET env=COALESCE(?,env),"order"=COALESCE(?,"order"),updatedAt=? WHERE id=?',
  ).run(p.env ? JSON.stringify(sanitizeEnv(p.env)) : null, p.order ?? null, stamp(), p.id)
  return providerDetail(db, p.id)
}
const providerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw),
    db = sql(ctx)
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
