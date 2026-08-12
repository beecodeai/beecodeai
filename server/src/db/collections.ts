/**
 * Collections 数据库操作 — CRUD
 *
 * 自增 integer 主键。repo_ids 存储为 JSON 字符串。
 * 硬删除。
 */
import { desc, eq } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { collections } from './schema'

export interface CollectionRow {
  id: number
  name: string
  repo_ids: string[]
  order: number
  created_at: number
  updated_at: number
}

/** drizzle 查询结果行类型 */
type CollectionDbRow = {
  id: number
  name: string
  repoIds: string | null
  order: number | null
  createdAt: number
  updatedAt: number
}

/** 将 drizzle 查询结果映射为 CollectionRow（snake_case） */
function toCollectionRow(row: CollectionDbRow): CollectionRow {
  return {
    id: row.id,
    name: row.name,
    repo_ids: row.repoIds ? JSON.parse(row.repoIds) : [],
    order: row.order ?? 0,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

interface CreateCollectionData {
  name: string
  repo_ids?: string[]
}

interface UpdateCollectionData {
  name?: string
  repo_ids?: string[]
  order?: number
}

export function listCollections(db: DrizzleDb): CollectionRow[] {
  const rows = db
    .select()
    .from(collections)
    .orderBy(desc(collections.order), desc(collections.createdAt))
    .all() as CollectionDbRow[]
  return rows.map(toCollectionRow)
}

export function getCollection(db: DrizzleDb, id: number): CollectionRow | undefined {
  const row = db.select().from(collections).where(eq(collections.id, id)).get() as
    | CollectionDbRow
    | undefined
  return row ? toCollectionRow(row) : undefined
}

export function createCollection(db: DrizzleDb, data: CreateCollectionData): CollectionRow {
  const now = Date.now()
  const result = db
    .insert(collections)
    .values({
      name: data.name,
      repoIds: data.repo_ids ? JSON.stringify(data.repo_ids) : '[]',
      order: 0,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return getCollection(db, result.lastInsertRowid as number)!
}

export function updateCollection(
  db: DrizzleDb,
  id: number,
  data: UpdateCollectionData,
): CollectionRow | undefined {
  const existing = getCollection(db, id)
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.name !== undefined) sets.name = data.name
  if (data.repo_ids !== undefined) sets.repoIds = JSON.stringify(data.repo_ids)
  if (data.order !== undefined) sets.order = data.order

  db.update(collections).set(sets).where(eq(collections.id, id)).run()
  return getCollection(db, id)
}

export function deleteCollection(db: DrizzleDb, id: number): boolean {
  const existing = getCollection(db, id)
  if (!existing) return false
  db.delete(collections).where(eq(collections.id, id)).run()
  return true
}
