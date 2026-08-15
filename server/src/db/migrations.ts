import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
export const SERVER_MIGRATION_ID = '0000_server_canonical'
const REMOVE_AGENT_SELF_TEST_LOCKS_MIGRATION_ID = '0001_remove_agent_self_test_locks'
const migrationSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0000_server_canonical.sql'),
  'utf8',
)
const removeAgentSelfTestLocksSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0001_remove_agent_self_test_locks.sql'),
  'utf8',
)
function userTables(sqlite: Database.Database): string[] {
  return sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => (row as { name: string }).name)
}
function resetCopiedEmptyDaemonSchema(sqlite: Database.Database, tables: string[]): void {
  const copiedMarkers = ['agents', 'repos', 'tasks', 'task_events', 'sessions', 'stages']
  if (!copiedMarkers.every((name) => tables.includes(name)))
    throw new Error('UnsupportedExistingSchema')
  for (const table of tables.filter((name) => !name.startsWith('__drizzle'))) {
    const count = (
      sqlite.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number }
    ).count
    if (count !== 0) throw new Error(`LegacySchemaContainsData:${table}`)
  }
  sqlite.pragma('foreign_keys = OFF')
  for (const table of tables) sqlite.exec(`DROP TABLE "${table}"`)
  sqlite.pragma('foreign_keys = ON')
}
function migrationApplied(sqlite: Database.Database, id: string): boolean {
  return Boolean(sqlite.prepare('SELECT 1 FROM __server_migrations WHERE id=?').get(id))
}
function recordMigration(sqlite: Database.Database, id: string): void {
  sqlite.prepare('INSERT INTO __server_migrations(id,applied_at) VALUES(?,?)').run(id, Date.now())
}
export function migrateServerDatabase(sqlite: Database.Database): void {
  sqlite.exec(
    'CREATE TABLE IF NOT EXISTS __server_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
  )
  if (!migrationApplied(sqlite, SERVER_MIGRATION_ID)) {
    const tables = userTables(sqlite).filter((name) => name !== '__server_migrations')
    const transaction = sqlite.transaction(() => {
      if (tables.length > 0) resetCopiedEmptyDaemonSchema(sqlite, tables)
      sqlite.exec(migrationSql)
      recordMigration(sqlite, SERVER_MIGRATION_ID)
    })
    try {
      transaction()
    } catch (error) {
      try {
        sqlite.exec('DROP TABLE IF EXISTS __server_migrations')
      } catch {}
      throw error
    }
  }
  if (!migrationApplied(sqlite, REMOVE_AGENT_SELF_TEST_LOCKS_MIGRATION_ID))
    sqlite.transaction(() => {
      sqlite.exec(removeAgentSelfTestLocksSql)
      recordMigration(sqlite, REMOVE_AGENT_SELF_TEST_LOCKS_MIGRATION_ID)
    })()
}
