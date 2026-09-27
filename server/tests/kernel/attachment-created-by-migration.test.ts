import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0047_attachment-created-by.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function legacyDatabase() {
  const target = await createTestDatabase('beecodeai_t43681_attachment')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  await client.query(
    'CREATE TABLE "attachments" ("id" text PRIMARY KEY, "taskId" integer, "filename" text NOT NULL, "extension" text NOT NULL, "sizeBytes" bigint NOT NULL, "isTemporaryCredential" boolean NOT NULL DEFAULT false, "contentDeletedAt" bigint, "createdAt" bigint NOT NULL)',
  )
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

describe('attachments createdByUserId migration', () => {
  it('adds a nullable createdByUserId column and preserves legacy rows', async () => {
    const { client } = await legacyDatabase()
    try {
      const insert =
        'INSERT INTO "attachments" ("id","taskId","filename","extension","sizeBytes","createdAt") VALUES ($1,$2,$3,$4,$5,$6)'
      await client.query(insert, ['legacy-orphan', null, 'a.png', 'png', 1, 1])
      await client.query(insert, ['legacy-attached', 7, 'b.png', 'png', 2, 2])

      await runMigration(client)

      const columns = await client.query<{ column_name: string; is_nullable: string }>(
        'SELECT "column_name","is_nullable" FROM information_schema.columns WHERE "table_name"=$1 AND "column_name"=$2',
        ['attachments', 'createdByUserId'],
      )
      expect(columns.rows).toEqual([{ column_name: 'createdByUserId', is_nullable: 'YES' }])

      const rows = await client.query(
        'SELECT "id","taskId","createdByUserId" FROM "attachments" ORDER BY "id"',
      )
      expect(rows.rows).toEqual([
        { id: 'legacy-attached', taskId: 7, createdByUserId: null },
        { id: 'legacy-orphan', taskId: null, createdByUserId: null },
      ])
    } finally {
      await client.end()
    }
  })
})
