import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0046_memory-pool-owner.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function legacyDatabase() {
  const target = await createTestDatabase('beecodeai_t43677_memory_pool')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  await client.query(`
    CREATE TABLE "users" (
      "id" integer PRIMARY KEY,
      "email" text NOT NULL,
      "status" text NOT NULL,
      "isSuperAdmin" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "memoryPools" (
      "id" integer PRIMARY KEY,
      "name" text NOT NULL,
      "mergedIntoPoolId" integer,
      "deletedAt" bigint,
      "createdAt" bigint NOT NULL,
      "updatedAt" bigint NOT NULL
    );
    CREATE UNIQUE INDEX "idx_memoryPools_active_name" ON "memoryPools" (lower("name")) WHERE "deletedAt" IS NULL;
  `)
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

describe('Memory Pool owner migration', () => {
  it('backfills existing pools to the bootstrap superadmin and enforces per-owner uniqueness', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query(`
        INSERT INTO "users" ("id","email","status","isSuperAdmin") VALUES
          (1,'admin@example.test','active',true),(2,'member@example.test','active',false);
        INSERT INTO "memoryPools" ("id","name","createdAt","updatedAt") VALUES
          (1,'Alpha',1,1),
          (2,'Beta',2,2);
        UPDATE "memoryPools" SET "deletedAt" = 5 WHERE "id" = 2;
      `)

      await runMigration(client)

      const pools = await client.query(
        'SELECT "id","ownerUserId","deletedAt" FROM "memoryPools" ORDER BY "id"',
      )
      expect(pools.rows).toEqual([
        { id: 1, ownerUserId: 1, deletedAt: null },
        { id: 2, ownerUserId: 1, deletedAt: '5' },
      ])
      const nullable = await client.query(
        `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'memoryPools' AND column_name = 'ownerUserId'`,
      )
      expect(nullable.rows).toEqual([{ is_nullable: 'NO' }])
      const indexes = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'memoryPools' ORDER BY indexname`,
      )
      const indexNames = indexes.rows.map((row) => row.indexname)
      expect(indexNames).toContain('idx_memoryPools_owner_name')
      expect(indexNames).not.toContain('idx_memoryPools_active_name')

      // 不同 owner 可同名；同 owner 同名被拒。
      await client.query(
        `INSERT INTO "memoryPools" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (3,2,'Alpha',1,1)`,
      )
      await expect(
        client.query(
          `INSERT INTO "memoryPools" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (4,1,'alpha',1,1)`,
        ),
      ).rejects.toThrow()
    } finally {
      await client.end()
    }
  })

  it('rolls back atomically when existing pools have no active superadmin', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query(`
        INSERT INTO "users" ("id","email","status","isSuperAdmin") VALUES (1,'member@example.test','active',false);
        INSERT INTO "memoryPools" ("id","name","createdAt","updatedAt") VALUES (1,'Alpha',1,1);
      `)

      await expect(runMigration(client)).rejects.toThrow()

      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'memoryPools' ORDER BY column_name`,
      )
      expect(columns.rows.map((row) => row.column_name)).not.toContain('ownerUserId')
      const indexes = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'memoryPools'`,
      )
      expect(indexes.rows.map((row) => row.indexname)).toContain('idx_memoryPools_active_name')
    } finally {
      await client.end()
    }
  })

  it('migrates a userless legacy database with owner 0 instead of blocking startup', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query(
        'INSERT INTO "memoryPools" ("id","name","createdAt","updatedAt") VALUES (1,$$Alpha$$,1,1)',
      )
      await runMigration(client)
      const pools = await client.query('SELECT "id","ownerUserId" FROM "memoryPools" ORDER BY "id"')
      expect(pools.rows).toEqual([{ id: 1, ownerUserId: 0 }])
    } finally {
      await client.end()
    }
  })
})
