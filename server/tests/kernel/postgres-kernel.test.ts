import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, resolveServerDatabaseUrl } from '../../src/db/database.js'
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
      expect(schema.columns.taskEvents).toContain('taskId')
      expect(schema.columns.repos).toContain('localPath')
      expect(schema.foreignKeys).toEqual([])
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
      expect(migrations.rows).toHaveLength(1)
      expect(migrations.rows[0]?.count).toBeGreaterThan(0)
    } finally {
      await reopened.close()
    }
  })
})
