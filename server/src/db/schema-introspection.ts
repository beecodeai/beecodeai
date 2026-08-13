import type Database from 'better-sqlite3'
export interface SchemaInspection {
  tables: string[]
  columns: Record<string, string[]>
  ddl: string[]
}
export function inspectCanonicalSchema(sqlite: Database.Database): SchemaInspection {
  const rows = sqlite
    .prepare(
      "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string; sql: string | null }>
  const tables = rows.filter((row) => row.sql?.startsWith('CREATE TABLE')).map((row) => row.name)
  const columns = Object.fromEntries(
    tables.map((table) => [
      table,
      (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    ]),
  )
  return { tables, columns, ddl: rows.flatMap((row) => (row.sql ? [row.sql] : [])) }
}
