/**
 * Model Providers 数据库操作 — CRUD
 *
 * provider 配置从 ccc.json 同步到数据库，作为 session 启动的唯一数据源。
 * env 存储为 JSON 字符串，读取时解析为对象。
 */
import { eq } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { modelProviders } from './schema'

export interface ModelProviderRow {
  id: string
  env: Record<string, string>
  created_at: number
  updated_at: number
}

function toRow(row: {
  id: string
  env: string
  createdAt: number
  updatedAt: number
}): ModelProviderRow {
  return {
    id: row.id,
    env: JSON.parse(row.env),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function listModelProviders(db: DrizzleDb): ModelProviderRow[] {
  const rows = db.select().from(modelProviders).all()
  return rows.map(toRow)
}

export function getModelProvider(db: DrizzleDb, id: string): ModelProviderRow | undefined {
  const row = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()
  return row ? toRow(row) : undefined
}

export function upsertModelProvider(
  db: DrizzleDb,
  id: string,
  env: Record<string, string>,
): ModelProviderRow {
  const now = Date.now()
  const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()

  if (existing) {
    db.update(modelProviders)
      .set({ env: JSON.stringify(env), updatedAt: now })
      .where(eq(modelProviders.id, id))
      .run()
  } else {
    db.insert(modelProviders)
      .values({
        id,
        env: JSON.stringify(env),
        createdAt: now,
        updatedAt: now,
      })
      .run()
  }

  return getModelProvider(db, id)!
}

export function createModelProvider(
  db: DrizzleDb,
  id: string,
  env: Record<string, string> = {},
): ModelProviderRow {
  const now = Date.now()
  db.insert(modelProviders)
    .values({
      id,
      env: JSON.stringify(env),
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return getModelProvider(db, id)!
}

export function updateModelProvider(
  db: DrizzleDb,
  id: string,
  env: Record<string, string>,
): ModelProviderRow | undefined {
  const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()
  if (!existing) return undefined

  const now = Date.now()
  db.update(modelProviders)
    .set({ env: JSON.stringify(env), updatedAt: now })
    .where(eq(modelProviders.id, id))
    .run()
  return getModelProvider(db, id)
}

export function deleteModelProvider(db: DrizzleDb, id: string): boolean {
  const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()
  if (!existing) return false

  db.delete(modelProviders).where(eq(modelProviders.id, id)).run()
  return true
}
