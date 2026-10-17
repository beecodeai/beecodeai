import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  databasePoolConfig,
  openDatabase,
  resolveServerDatabaseUrl,
} from '../../src/db/database.js'
import { inspectCanonicalSchema } from '../../src/db/schema-introspection.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function isolatedDatabase() {
  const target = await createTestDatabase('beecodeai_t541_kernel')
  databases.push(target)
  return target
}

describe('PostgreSQL database kernel', () => {
  it('bounds PostgreSQL pool connection, query, lock, and idle waits', () => {
    const previous = process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
    delete process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
    try {
      expect(databasePoolConfig('postgresql://app@example.test/beecodeai')).toMatchObject({
        max: 5,
        connectionTimeoutMillis: 10_000,
        statement_timeout: 30_000,
        lock_timeout: 10_000,
        idleTimeoutMillis: 30_000,
        idle_in_transaction_session_timeout: 30_000,
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
      else process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX = previous
    }
  })

  it('requires the production database URL', () => {
    const previous = process.env.BEECODEAI_SERVER_DATABASE_URL
    delete process.env.BEECODEAI_SERVER_DATABASE_URL
    try {
      expect(() => resolveServerDatabaseUrl()).toThrow('BEECODEAI_SERVER_DATABASE_URL is required')
    } finally {
      if (previous !== undefined) process.env.BEECODEAI_SERVER_DATABASE_URL = previous
    }
  })

  it('migrates a fresh PostgreSQL 17 database with quoted camelCase schema', async () => {
    const target = await isolatedDatabase()
    const database = await openDatabase(target.appUrl)
    try {
      const version = await database.orm.execute<{ major: number }>(
        sql`SELECT current_setting('server_version_num')::integer / 10000 AS major`,
      )
      expect(version.rows).toEqual([{ major: 17 }])

      const schema = await inspectCanonicalSchema(database.orm)
      expect(schema.tables).toContain('taskEvents')
      expect(schema.tables).toContain('searchOutbox')
      expect(schema.tables).toContain('searchRebuilds')
      expect(schema.tables).toContain('memoryEntries')
      expect(schema.columns.memoryEntries).toContain('tokenCount')
      expect(schema.columns.users).toContain('lastPullRequestComputerId')
      expect(schema.columns.taskEvents).toContain('taskId')
      expect(schema.columns.repos).toContain('localPath')
      // 旧记忆机制已随 0052 删除（负向断言即 drop 的验收证据）。
      expect(schema.tables).not.toContain('memories')
      expect(schema.tables).not.toContain('memoryPools')
      expect(schema.tables).not.toContain('memoryReinforces')
      expect(schema.columns.agents).not.toContain('memoryPoolId')
      expect(schema.columns.computers).not.toContain('daemonEndpoint')
      expect(schema.columns.tasks).not.toContain('isPinned')
      expect(schema.foreignKeys).toEqual([])

      const workdirCacheColumn = await database.orm.execute<{ dataType: string }>(sql`
        SELECT data_type AS "dataType"
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'repos'
          AND column_name = 'workdirCacheJson'
      `)
      expect(workdirCacheColumn.rows).toEqual([{ dataType: 'text' }])
    } finally {
      await database.close()
    }
  })

  it('serializes concurrent migrations and can reopen the migrated database', async () => {
    const target = await isolatedDatabase()
    const [first, second] = await Promise.all([
      openDatabase(target.appUrl),
      openDatabase(target.appUrl),
    ])
    await Promise.all([first.close(), second.close()])

    const reopened = await openDatabase(target.appUrl)
    try {
      const migrations = await reopened.orm.execute<{ count: number }>(
        sql`SELECT count(*)::integer AS count FROM "__drizzle_migrations"`,
      )
      expect(migrations.rows).toEqual([{ count: 2 }])
    } finally {
      await reopened.close()
    }
  })

  it('openDatabase({ migrate: false }) skips migrations; the default applies them', async () => {
    const target = await isolatedDatabase()
    const noMigrate = await openDatabase(target.appUrl, { migrate: false })
    try {
      const table = await noMigrate.orm.execute<{ name: string | null }>(
        sql`SELECT to_regclass('public.__drizzle_migrations')::text AS name`,
      )
      expect(table.rows).toEqual([{ name: null }])
    } finally {
      await noMigrate.close()
    }
    const migrated = await openDatabase(target.appUrl)
    try {
      const migrations = await migrated.orm.execute<{ count: number }>(
        sql`SELECT count(*)::integer AS count FROM "__drizzle_migrations"`,
      )
      expect(migrations.rows).toEqual([{ count: 2 }])
    } finally {
      await migrated.close()
    }
  })
})
