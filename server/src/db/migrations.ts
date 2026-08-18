import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { PoolClient } from 'pg'
import * as schema from './schema.js'

const MIGRATION_LOCK_ID = '541017'

export async function migrateServerDatabase(client: PoolClient): Promise<void> {
  await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID])
  try {
    const orm = drizzle(client, { schema })
    await migrate(orm, {
      migrationsFolder: join(import.meta.dirname, '../../drizzle'),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
  }
}
