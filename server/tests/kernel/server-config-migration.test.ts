import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0026_server-configs.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function freshDatabase() {
  const target = await createTestDatabase('beecodeai_t43418_serverconf')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  return { client, target }
}

async function runMigration(client: Client) {
  await client.query('BEGIN')
  try {
    await client.query(migrationSql)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

describe('Server config migration', () => {
  it('creates the table with exactly the four frozen columns and no deletedAt', async () => {
    const { client } = await freshDatabase()
    try {
      await runMigration(client)

      const columns = await client.query<{ column_name: string; is_nullable: string }>(`
        SELECT column_name, is_nullable
        FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'serverConfigs'
      `)
      expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
        'key',
        'updatedAt',
        'updatedByUserId',
        'value',
      ])

      const primaryKey = await client.query<{ column_name: string }>(`
        SELECT kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
        WHERE tc.table_schema = current_schema()
          AND tc.table_name = 'serverConfigs'
          AND tc.constraint_type = 'PRIMARY KEY'
      `)
      expect(primaryKey.rows.map((row) => row.column_name)).toEqual(['key'])
    } finally {
      await client.end()
    }
  })

  it('enforces the key length check on both bounds', async () => {
    const { client } = await freshDatabase()
    try {
      await runMigration(client)

      const insert = (key: string) =>
        client.query(
          'INSERT INTO "serverConfigs" ("key", "value", "updatedAt", "updatedByUserId") VALUES ($1, $2, $3, $4)',
          [key, 'v', 1, 1],
        )

      await expect(insert('')).rejects.toThrow(/serverConfigs_key_length/)
      await expect(insert('k'.repeat(121))).rejects.toThrow(/serverConfigs_key_length/)
      await expect(insert('k')).resolves.toBeDefined()
      await expect(insert('k'.repeat(120))).resolves.toBeDefined()

      const rows = await client.query<{ length: number }>(
        'SELECT char_length("key") AS length FROM "serverConfigs" ORDER BY length',
      )
      expect(rows.rows.map((row) => row.length)).toEqual([1, 120])
    } finally {
      await client.end()
    }
  })

  it('keeps one row per key through upsert and releases the slot on delete', async () => {
    const { client } = await freshDatabase()
    try {
      await runMigration(client)
      const upsert = (value: string, at: number) =>
        client.query(
          'INSERT INTO "serverConfigs" ("key", "value", "updatedAt", "updatedByUserId") VALUES ($1, $2, $3, $4) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = EXCLUDED."updatedAt", "updatedByUserId" = EXCLUDED."updatedByUserId"',
          ['meilisearch.indexName', value, at, 7],
        )

      await upsert('tasks', 1)
      await upsert('tasks_v2', 2)
      const kept = await client.query<{ value: string; updatedAt: string }>(
        'SELECT "value", "updatedAt" FROM "serverConfigs" WHERE "key" = $1',
        ['meilisearch.indexName'],
      )
      expect(kept.rows).toEqual([{ value: 'tasks_v2', updatedAt: '2' }])

      const deleted = await client.query('DELETE FROM "serverConfigs" WHERE "key" = $1', [
        'meilisearch.indexName',
      ])
      expect(deleted.rowCount).toBe(1)
      const again = await client.query('DELETE FROM "serverConfigs" WHERE "key" = $1', [
        'meilisearch.indexName',
      ])
      expect(again.rowCount).toBe(0)
    } finally {
      await client.end()
    }
  })
})
