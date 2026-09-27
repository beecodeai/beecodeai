import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0044_model-provider-owner.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function legacyDatabase() {
  const target = await createTestDatabase('beecodeai_t43667_provider')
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
    CREATE TABLE "computers" (
      "id" integer PRIMARY KEY,
      "ownerUserId" integer NOT NULL
    );
    CREATE TABLE "modelProviders" (
      "id" integer PRIMARY KEY,
      "name" text NOT NULL,
      "apiKey" text NOT NULL DEFAULT '',
      "anthropicUrl" text,
      "openaiUrl" text,
      "isSupportResponsesApi" boolean NOT NULL DEFAULT false,
      "localGatewayEnabled" boolean NOT NULL DEFAULT false,
      "models" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "order" integer,
      "deletedAt" bigint,
      "createdAt" bigint NOT NULL,
      "updatedAt" bigint NOT NULL
    );
    CREATE UNIQUE INDEX "idx_modelProviders_active_name" ON "modelProviders" (lower("name")) WHERE "deletedAt" IS NULL;
    CREATE TABLE "agents" (
      "id" integer PRIMARY KEY,
      "providerId" integer
    );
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

describe('Model Provider owner migration', () => {
  it('backfills existing Providers to the bootstrap superadmin and keeps Agent references', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query(`
        INSERT INTO "users" ("id","email","status","isSuperAdmin") VALUES
          (1,'admin@example.test','active',true),(2,'member@example.test','active',false);
        INSERT INTO "modelProviders" ("id","name","apiKey","anthropicUrl","models","createdAt","updatedAt") VALUES
          (1,'Anthropic','key','https://anthropic.test','[{"id":"claude"}]'::jsonb,1,1),
          (2,'Retired','','https://retired.test','[]'::jsonb,1,1);
        UPDATE "modelProviders" SET "deletedAt" = 5 WHERE "id" = 2;
        INSERT INTO "agents" ("id","providerId") VALUES (11,1),(12,2);
      `)

      await runMigration(client)

      const providers = await client.query(
        'SELECT "id","ownerUserId","deletedAt" FROM "modelProviders" ORDER BY "id"',
      )
      expect(providers.rows).toEqual([
        { id: 1, ownerUserId: 1, deletedAt: null },
        { id: 2, ownerUserId: 1, deletedAt: '5' },
      ])
      const agents = await client.query('SELECT "id","providerId" FROM "agents" ORDER BY "id"')
      expect(agents.rows).toEqual([
        { id: 11, providerId: 1 },
        { id: 12, providerId: 2 },
      ])

      const indexes = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'modelProviders' ORDER BY indexname`,
      )
      const indexNames = indexes.rows.map((row) => row.indexname)
      expect(indexNames).toContain('idx_modelProviders_owner_name')
      expect(indexNames).toContain('idx_modelProviders_ownerUserId')
      expect(indexNames).not.toContain('idx_modelProviders_active_name')

      // 唯一名改为按 owner：不同 owner 可同名，同 owner 同名被拒。
      await client.query(
        `INSERT INTO "modelProviders" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (3,2,'Anthropic',1,1)`,
      )
      await expect(
        client.query(
          `INSERT INTO "modelProviders" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (4,1,'anthropic',1,1)`,
        ),
      ).rejects.toThrow()
    } finally {
      await client.end()
    }
  })

  it('rolls back atomically when existing Providers have no active superadmin', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query(`
        INSERT INTO "users" ("id","email","status","isSuperAdmin") VALUES (1,'member@example.test','active',false);
        INSERT INTO "modelProviders" ("id","name","createdAt","updatedAt") VALUES (1,'Anthropic',1,1);
      `)

      await expect(runMigration(client)).rejects.toThrow()

      const columns = await client.query<{ column_name: string }>(
        'SELECT column_name FROM information_schema.columns WHERE table_name = ' +
          "'modelProviders'" +
          ' ORDER BY column_name',
      )
      expect(columns.rows.map((row) => row.column_name)).not.toContain('ownerUserId')
      const indexes = await client.query<{ indexname: string }>(
        'SELECT indexname FROM pg_indexes WHERE tablename = ' + "'modelProviders'",
      )
      expect(indexes.rows.map((row) => row.indexname)).toContain('idx_modelProviders_active_name')
    } finally {
      await client.end()
    }
  })
})
