/**
 * Model Providers 数据库操作 — CRUD
 *
 * provider 配置从 ccc.json 同步到数据库，作为 session 启动的唯一数据源。
 * env 存储为 JSON 字符串，读取时解析为对象。
 */
import { asc, eq, sql } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { modelProviders } from './schema'

export interface ModelProviderRow {
  id: string
  env: Record<string, string>
  order: number | null
  created_at: number
  updated_at: number
}

function toRow(row: {
  id: string
  env: string
  order: number | null
  createdAt: number
  updatedAt: number
}): ModelProviderRow {
  return {
    id: row.id,
    env: JSON.parse(row.env),
    order: row.order,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

/**
 * 清洗 env：trim 每个 value 的首尾空格。
 *
 * 防御用户输入/复制粘贴带入的首尾空格——典型场景是 baseURL 末尾粘进空格，
 * 导致请求 URL 非法（HTTP 000），API key/model 名带空格则认证/路由失败。
 * 只 trim value，不动 key（provider env 的 key 是固定大写标识符）。
 */
function sanitizeEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    result[key] = typeof value === 'string' ? value.trim() : value
  }
  return result
}

export function listModelProviders(db: DrizzleDb): ModelProviderRow[] {
  const rows = db
    .select()
    .from(modelProviders)
    .orderBy(
      // NULL order 排最后，同 order 按 ID 字母排序
      sql`CASE WHEN ${modelProviders.order} IS NULL THEN 1 ELSE 0 END`,
      asc(modelProviders.order),
      asc(modelProviders.id),
    )
    .all()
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
  order?: number | null,
): ModelProviderRow {
  const now = Date.now()
  const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()

  if (existing) {
    // order 不传则保留已有值
    const effectiveOrder = order !== undefined ? order : existing.order
    db.update(modelProviders)
      .set({ env: JSON.stringify(sanitizeEnv(env)), order: effectiveOrder, updatedAt: now })
      .where(eq(modelProviders.id, id))
      .run()
  } else {
    db.insert(modelProviders)
      .values({
        id,
        env: JSON.stringify(sanitizeEnv(env)),
        order: order ?? null,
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
  order?: number | null,
): ModelProviderRow {
  const now = Date.now()
  db.insert(modelProviders)
    .values({
      id,
      env: JSON.stringify(sanitizeEnv(env)),
      order: order ?? null,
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
  order?: number | null,
): ModelProviderRow | undefined {
  const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()
  if (!existing) return undefined

  const now = Date.now()
  const setData: Record<string, unknown> = { env: JSON.stringify(sanitizeEnv(env)), updatedAt: now }
  if (order !== undefined) {
    setData.order = order
  }
  db.update(modelProviders).set(setData).where(eq(modelProviders.id, id)).run()
  return getModelProvider(db, id)
}

export function deleteModelProvider(db: DrizzleDb, id: string): boolean {
  const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get()
  if (!existing) return false

  db.delete(modelProviders).where(eq(modelProviders.id, id)).run()
  return true
}
