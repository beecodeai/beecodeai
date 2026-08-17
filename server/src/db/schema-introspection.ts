import { sql } from 'drizzle-orm'
import type { ServerOrm } from './database.js'

export interface SchemaInspection {
  tables: string[]
  columns: Record<string, string[]>
  foreignKeys: string[]
}

export async function inspectCanonicalSchema(orm: ServerOrm): Promise<SchemaInspection> {
  const tableResult = await orm.execute<{ tableName: string }>(sql`
    SELECT table_name AS "tableName"
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `)
  const columnResult = await orm.execute<{ tableName: string; columnName: string }>(sql`
    SELECT table_name AS "tableName", column_name AS "columnName"
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `)
  const foreignKeyResult = await orm.execute<{ name: string }>(sql`
    SELECT conname AS name
    FROM pg_constraint
    WHERE contype = 'f' AND connamespace = 'public'::regnamespace
    ORDER BY conname
  `)
  const columns: Record<string, string[]> = {}
  for (const row of columnResult.rows) {
    const tableColumns = columns[row.tableName] ?? []
    tableColumns.push(row.columnName)
    columns[row.tableName] = tableColumns
  }
  return {
    tables: tableResult.rows.map((row) => row.tableName),
    columns,
    foreignKeys: foreignKeyResult.rows.map((row) => row.name),
  }
}
