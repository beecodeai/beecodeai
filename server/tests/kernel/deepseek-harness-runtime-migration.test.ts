import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0019_deepseek-harness-runtime.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

it('adds DeepSeek Harness to an existing agents runtime constraint', async () => {
  const target = await createTestDatabase('beecodeai_deepseek_harness_runtime')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await client.query(`
      CREATE TABLE "agents" (
        "id" integer PRIMARY KEY,
        "runtimeType" text NOT NULL,
        CONSTRAINT "agents_runtimeType" CHECK ("runtimeType" IN ('claude','codex','opencode','codebuddy','goose','mimocode','qwencode','kimicode','pi'))
      );
      INSERT INTO "agents" VALUES (1, 'claude');
    `)
    await expect(
      client.query(`INSERT INTO "agents" VALUES (2, 'deepseekharness')`),
    ).rejects.toThrow()

    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(`INSERT INTO "agents" VALUES (2, 'deepseekharness')`)

    const result = await client.query(`SELECT "id", "runtimeType" FROM "agents" ORDER BY "id"`)
    expect(result.rows).toEqual([
      { id: 1, runtimeType: 'claude' },
      { id: 2, runtimeType: 'deepseekharness' },
    ])
    await expect(client.query(`INSERT INTO "agents" VALUES (3, 'unknown')`)).rejects.toThrow()
  } finally {
    await client.end()
  }
})
