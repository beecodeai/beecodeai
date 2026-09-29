import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool, type PoolConfig } from 'pg'
import { migrateServerDatabase } from './migrations.js'
import * as schema from './schema.js'

export type ServerOrm = NodePgDatabase<typeof schema>

export interface ServerDatabase {
  readonly orm: ServerOrm
  close(): Promise<void>
}

export function resolveServerDatabaseUrl(): string {
  const value = process.env.BEECODEAI_SERVER_DATABASE_URL
  if (!value) throw new Error('BEECODEAI_SERVER_DATABASE_URL is required')
  return value
}

function resolvePoolMax(): number {
  const raw = process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
  if (!raw) return 5
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error('BEECODEAI_SERVER_DATABASE_POOL_MAX must be a positive integer')
  return value
}

export function databasePoolConfig(connectionString: string): PoolConfig {
  return {
    connectionString,
    max: resolvePoolMax(),
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    lock_timeout: 10_000,
    idleTimeoutMillis: 30_000,
    idle_in_transaction_session_timeout: 30_000,
  }
}

export async function openDatabase(
  connectionString = resolveServerDatabaseUrl(),
  options: { migrate?: boolean } = {},
): Promise<ServerDatabase> {
  const pool = new Pool(databasePoolConfig(connectionString))
  try {
    const client = await pool.connect()
    try {
      const result = await client.query<{ major: number }>(
        "SELECT current_setting('server_version_num')::integer / 10000 AS major",
      )
      if (result.rows[0]?.major !== 17)
        throw new Error(
          `BeeCodeAI Server requires PostgreSQL 17 (received ${result.rows[0]?.major ?? 'unknown'})`,
        )
      if (options.migrate !== false) await migrateServerDatabase(client)
    } finally {
      client.release()
    }
    return { orm: drizzle(pool, { schema }), close: () => pool.end() }
  } catch (error) {
    await pool.end()
    throw error
  }
}
