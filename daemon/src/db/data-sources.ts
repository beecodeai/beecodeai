/**
 * Data Sources 数据库操作 — CRUD
 *
 * slug 即主键 id，创建后不可变。
 * 硬删除。
 * env_text 存储 .env 格式密钥文本，API 返回时脱敏。
 */
import { desc, eq } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { dataSources } from './schema'

export interface DataSourceRow {
  id: string
  name: string
  description: string
  instructions: string
  env_text: string
  created_at: number
  updated_at: number
}

type DataSourceDbRow = {
  id: string
  name: string
  description: string
  instructions: string
  envText: string
  createdAt: number
  updatedAt: number
}

function toRow(row: DataSourceDbRow): DataSourceRow {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    env_text: row.envText,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

interface CreateDataSourceData {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

interface UpdateDataSourceData {
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

export function listDataSources(db: DrizzleDb): DataSourceRow[] {
  const rows = db
    .select()
    .from(dataSources)
    .orderBy(desc(dataSources.createdAt))
    .all() as DataSourceDbRow[]
  return rows.map(toRow)
}

export function getDataSource(db: DrizzleDb, id: string): DataSourceRow | undefined {
  const row = db.select().from(dataSources).where(eq(dataSources.id, id)).get() as
    | DataSourceDbRow
    | undefined
  return row ? toRow(row) : undefined
}

export function createDataSource(db: DrizzleDb, data: CreateDataSourceData): DataSourceRow {
  const now = Date.now()
  db.insert(dataSources)
    .values({
      id: data.id,
      name: data.name ?? '',
      description: data.description ?? '',
      instructions: data.instructions ?? '',
      envText: data.env_text ?? '',
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return getDataSource(db, data.id)!
}

export function updateDataSource(
  db: DrizzleDb,
  id: string,
  data: UpdateDataSourceData,
): DataSourceRow | undefined {
  const existing = getDataSource(db, id)
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.name !== undefined) sets.name = data.name
  if (data.description !== undefined) sets.description = data.description
  if (data.instructions !== undefined) sets.instructions = data.instructions
  if (data.env_text !== undefined) sets.envText = data.env_text

  db.update(dataSources).set(sets).where(eq(dataSources.id, id)).run()
  return getDataSource(db, id)
}

export function deleteDataSource(db: DrizzleDb, id: string): boolean {
  const existing = getDataSource(db, id)
  if (!existing) return false
  db.delete(dataSources).where(eq(dataSources.id, id)).run()
  return true
}
