import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0055_auto-follow-up-done.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

it('closes auto follow-up on existing done and closed tasks only', async () => {
  const target = await createTestDatabase('beecodeai_auto_follow_up')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await client.query(`
      CREATE TABLE "tasks" (
        "id" integer PRIMARY KEY,
        "status" text NOT NULL,
        "workflowStage" text NOT NULL,
        "autoFollowUpEnabled" boolean NOT NULL DEFAULT false
      );
      INSERT INTO "tasks" VALUES
        (1,'open','done',true),
        (2,'closed','acceptance',true),
        (3,'open','developing',true),
        (4,'open','developing',false);
    `)
    await client.query(migrationSql)

    const result = await client.query(
      'SELECT "id","autoFollowUpEnabled" FROM "tasks" ORDER BY "id"',
    )
    expect(result.rows).toEqual([
      { id: 1, autoFollowUpEnabled: false },
      { id: 2, autoFollowUpEnabled: false },
      { id: 3, autoFollowUpEnabled: true },
      { id: 4, autoFollowUpEnabled: false },
    ])
  } finally {
    await client.end()
  }
})
