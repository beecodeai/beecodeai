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
  const r = db.prepare('SELECT * FROM agentMemories WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) nf('memory', String(id))
  return r
}
const memoryList: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ agentId: z.string(), includeDeleted: z.boolean().optional() }), raw)
  if (!get(sql(ctx), 'agents', p.agentId)) nf('agent', p.agentId)
  return {
    items: sql(ctx)
      .prepare(
        `SELECT * FROM agentMemories WHERE agentId=? ${p.includeDeleted ? '' : 'AND deletedAt IS NULL'} ORDER BY id`,
      )
      .all(p.agentId),
  }
}
const memoryAdd: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        agentId: z.string(),
        content: z.string().min(1),
        maintainedBy: z.enum(['human', 'agent']),
        createdTaskId: z.string().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'agents', p.agentId)) nf('agent', p.agentId)
  const t = stamp(),
    r = db
      .prepare(
        'INSERT INTO agentMemories(agentId,content,maintainedBy,createdTaskId,lastUsedTaskId,lastActivatedAt,createdAt,updatedAt,deletedAt) VALUES(?,?,?,?,NULL,?,?,?,NULL)',
      )
      .run(p.agentId, p.content, p.maintainedBy, p.createdTaskId ?? null, t, t, t)
  return memory(db, Number(r.lastInsertRowid))
}
const memoryEdit: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int(), content: z.string().min(1) }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('UPDATE agentMemories SET content=?,updatedAt=? WHERE id=?').run(
    p.content,
    stamp(),
    p.id,
  )
  return memory(db, p.id)
}
const memoryReinforce: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({ ids: z.array(z.number().int()).min(1), taskId: z.string().nullable().optional() }),
      raw,
    ),
    db = sql(ctx),
    t = stamp()
  for (const id of p.ids) {
    memory(db, id)
    db.prepare(
      'UPDATE agentMemories SET lastUsedTaskId=?,lastActivatedAt=?,updatedAt=? WHERE id=?',
    ).run(p.taskId ?? null, t, t, id)
  }
  return { updated: p.ids.length }
}
const memoryForget: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('UPDATE agentMemories SET deletedAt=?,updatedAt=? WHERE id=?').run(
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
  db.prepare('UPDATE agentMemories SET deletedAt=NULL,updatedAt=? WHERE id=?').run(stamp(), p.id)
  return memory(db, p.id)
}
const memoryPurge: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
    db = sql(ctx)
  memory(db, p.id)
  db.prepare('DELETE FROM agentMemories WHERE id=?').run(p.id)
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
