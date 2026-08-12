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
import type { RpcHandler } from './rpc.js'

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

export function registerMemoryRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'memory/list': memoryList,
    'memory/add': memoryAdd,
    'memory/edit': memoryEdit,
    'memory/reinforce': memoryReinforce,
    'memory/forget': memoryForget,
    'memory/restore': memoryRestore,
    'memory/purge': memoryPurge,
  }))
    register(method, handler)
}
