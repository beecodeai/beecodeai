import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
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

  it('upgrades workdirCacheJson from JSONB to text without changing JSON meaning', async () => {
    const target = await isolatedDatabase()
    const tempRoot = join(process.cwd(), 'tmp')
    mkdirSync(tempRoot, { recursive: true })
    const legacyMigrations = mkdtempSync(join(tempRoot, 'legacy-migrations-'))
    mkdirSync(join(legacyMigrations, 'meta'))
    cpSync(
      join(process.cwd(), 'drizzle/0000_canonical-postgresql.sql'),
      join(legacyMigrations, '0000_canonical-postgresql.sql'),
    )
    const journal = JSON.parse(
      readFileSync(join(process.cwd(), 'drizzle/meta/_journal.json'), 'utf8'),
    ) as { entries: unknown[] }
    writeFileSync(
      join(legacyMigrations, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }),
    )

    const legacyClient = new Client({ connectionString: target.appUrl })
    await legacyClient.connect()
    try {
      await migrate(drizzle(legacyClient), {
        migrationsFolder: legacyMigrations,
        migrationsSchema: 'public',
        migrationsTable: '__drizzle_migrations',
      })
      await legacyClient.query(`
        INSERT INTO "repos" ("name","repoType","workdirCacheJson","credentialIds","createdAt","updatedAt")
        VALUES
          ('object-cache','git','{"version":1,"entries":[]}'::jsonb,'[]'::jsonb,1,1),
          ('string-cache','git',to_jsonb('{"version":1,"entries":[]}'::text),'[]'::jsonb,1,1),
          ('null-cache','git',NULL,'[]'::jsonb,1,1)
      `)
    } finally {
      await legacyClient.end()
    }

    try {
      const database = await openDatabase(target.appUrl)
      try {
        const type = await database.orm.execute<{ dataType: string }>(sql`
          SELECT data_type AS "dataType"
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'repos'
            AND column_name = 'workdirCacheJson'
        `)
        expect(type.rows).toEqual([{ dataType: 'text' }])
        const values = await database.orm.execute<{ name: string; value: string | null }>(sql`
          SELECT "name", "workdirCacheJson" AS value
          FROM "repos"
          ORDER BY "name"
        `)
        expect(values.rows).toEqual([
          { name: 'null-cache', value: null },
          { name: 'object-cache', value: '{"entries": [], "version": 1}' },
          { name: 'string-cache', value: '{"version":1,"entries":[]}' },
        ])
      } finally {
        await database.close()
      }
    } finally {
      rmSync(legacyMigrations, { recursive: true, force: true })
    }
  })
})
