import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0029_dsh-tools-mode.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

it('adds a nullable toolsMode with a native/ptc CHECK to an existing agents table', async () => {
  const target = await createTestDatabase('beecodeai_agent_tools_mode')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await client.query(`
      CREATE TABLE "agents" (
        "id" integer PRIMARY KEY,
        "name" text NOT NULL
      );
      INSERT INTO "agents" VALUES (1, 'existing');
    `)

    await client.query(migrationSql)

    // 存量行保持 NULL（NULL ≡ native），不因新增约束失败。
    const existing = await client.query(`SELECT "id", "toolsMode" FROM "agents" WHERE "id" = 1`)
    expect(existing.rows).toEqual([{ id: 1, toolsMode: null }])

    await client.query(`INSERT INTO "agents" VALUES (2, 'native'), (3, 'ptc'), (4, 'null')`)
    await client.query(`UPDATE "agents" SET "toolsMode" = 'native' WHERE "id" = 2`)
    await client.query(`UPDATE "agents" SET "toolsMode" = 'ptc' WHERE "id" = 3`)
    await client.query(`UPDATE "agents" SET "toolsMode" = NULL WHERE "id" = 4`)
    for (const invalid of ['both', 'foo', '']) {
      await expect(
        client.query(`UPDATE "agents" SET "toolsMode" = $1 WHERE "id" = 1`, [invalid]),
      ).rejects.toThrow()
    }
    const result = await client.query(`SELECT "id", "toolsMode" FROM "agents" ORDER BY "id"`)
    expect(result.rows).toEqual([
      { id: 1, toolsMode: null },
      { id: 2, toolsMode: 'native' },
      { id: 3, toolsMode: 'ptc' },
      { id: 4, toolsMode: null },
    ])
  } finally {
    await client.end()
  }
})
