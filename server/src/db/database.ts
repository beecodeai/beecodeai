import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateServerDatabase } from './migrations.js'
export interface ServerDatabase {
  readonly sqlite: Database.Database
  close(): void
}
export function resolveServerDbPath(): string {
  if (process.env.BEECODEAI_SERVER_DB_PATH) return process.env.BEECODEAI_SERVER_DB_PATH
  const env = (process.env.BEECODEAI_SERVER_ENV ?? 'dev').toLowerCase()
  if (env === 'dev') return join(import.meta.dirname, '../../data/beecodeai-server-dev.db')
  const suffix = env === 'prod' ? '' : `-${env}`
  return join(homedir(), `.beecodeai-server${suffix}`, `beecodeai-server${suffix}.db`)
}
export function openDatabase(path = resolveServerDbPath()): ServerDatabase {
  mkdirSync(dirname(path), { recursive: true })
  const sqlite = new Database(path)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('synchronous = NORMAL')
  migrateServerDatabase(sqlite)
  return { sqlite, close: () => sqlite.close() }
}
