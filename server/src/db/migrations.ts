import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
export const SERVER_MIGRATION_ID = '0000_server_canonical'
const REMOVE_AGENT_SELF_TEST_LOCKS_MIGRATION_ID = '0001_remove_agent_self_test_locks'
const ATTACHMENT_MIGRATION_ID = '0002_attachment_identity'
const RELAX_GIT_REPO_URL_MIGRATION_ID = '0003_relax_git_repo_url'
const MEMORY_SCOPES_MIGRATION_ID = '0004_memory_scopes'
const migrationSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0000_server_canonical.sql'),
  'utf8',
)
const removeAgentSelfTestLocksSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0001_remove_agent_self_test_locks.sql'),
  'utf8',
)
const attachmentSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0002_attachment_identity.sql'),
  'utf8',
)
const relaxGitRepoUrlSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0003_relax_git_repo_url.sql'),
  'utf8',
)
const memoryScopesSql = readFileSync(
  join(import.meta.dirname, '../../drizzle/0004_memory_scopes.sql'),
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
  if (!migrationApplied(sqlite, ATTACHMENT_MIGRATION_ID))
    sqlite.transaction(() => {
      const columns = sqlite.prepare('PRAGMA table_info(attachments)').all() as Array<{
        name: string
      }>
      if (columns.some((column) => column.name === 'contentRef')) sqlite.exec(attachmentSql)
      recordMigration(sqlite, ATTACHMENT_MIGRATION_ID)
    })()
  if (!migrationApplied(sqlite, RELAX_GIT_REPO_URL_MIGRATION_ID)) {
    const hasRepos = userTables(sqlite).includes('repos')
    if (hasRepos) {
      sqlite.pragma('foreign_keys = OFF')
      sqlite.transaction(() => {
        sqlite.exec(relaxGitRepoUrlSql)
        recordMigration(sqlite, RELAX_GIT_REPO_URL_MIGRATION_ID)
      })()
      sqlite.pragma('foreign_keys = ON')
    } else recordMigration(sqlite, RELAX_GIT_REPO_URL_MIGRATION_ID)
  }
  if (!migrationApplied(sqlite, MEMORY_SCOPES_MIGRATION_ID)) {
    const hasLegacyMemories = userTables(sqlite).includes('agentMemories')
    if (hasLegacyMemories) {
      sqlite.pragma('foreign_keys = OFF')
      try {
        sqlite.transaction(() => {
          sqlite.exec(memoryScopesSql)
          recordMigration(sqlite, MEMORY_SCOPES_MIGRATION_ID)
        })()
      } finally {
        sqlite.pragma('foreign_keys = ON')
      }
      const violations = sqlite.pragma('foreign_key_check') as unknown[]
      if (violations.length > 0) throw new Error('MemoryScopesMigrationForeignKeyViolation')
    } else recordMigration(sqlite, MEMORY_SCOPES_MIGRATION_ID)
  }
}
