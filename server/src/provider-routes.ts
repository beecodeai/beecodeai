import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'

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

export function registerProviderRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'model-provider/create': providerCreate,
    'model-provider/list': providerList,
    'model-provider/get': providerGet,
    'model-provider/update': providerUpdate,
    'model-provider/delete': providerDelete,
  }))
    register(method, handler)
}
