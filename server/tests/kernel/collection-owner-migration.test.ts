import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0044_collection-owner.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

const preMigrationSchema = `
  CREATE TABLE "users" (
    "id" integer PRIMARY KEY,
    "status" text NOT NULL,
    "isSuperAdmin" boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "collections" (
    "id" integer PRIMARY KEY,
    "name" text NOT NULL,
    "repoIds" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "order" integer NOT NULL DEFAULT 0,
    "createdAt" bigint NOT NULL,
    "updatedAt" bigint NOT NULL
  );
  CREATE UNIQUE INDEX "idx_collections_name" ON "collections" USING btree (lower("name"));
`

async function openClient(prefix: string) {
  const target = await createTestDatabase(prefix)
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  return client
}

it('backfills existing collections to the bootstrap superadmin and enforces per-owner uniqueness', async () => {
  const client = await openClient('collection_owner')
  try {
    await client.query(preMigrationSchema)
    await client.query(
      `INSERT INTO "users" ("id","status","isSuperAdmin") VALUES (1,'active',true),(2,'active',false)`,
    )
    await client.query(
      `INSERT INTO "collections" ("id","name","repoIds","order","createdAt","updatedAt") VALUES
        (1,'Alpha','[]'::jsonb,0,1,1),
        (2,'Beta','[]'::jsonb,0,2,2)`,
    )

    await client.query(migrationSql)

    const rows = await client.query('SELECT "id","ownerUserId" FROM "collections" ORDER BY "id"')
    expect(rows.rows).toEqual([
      { id: 1, ownerUserId: 1 },
      { id: 2, ownerUserId: 1 },
    ])
    const nullable = await client.query(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'collections' AND column_name = 'ownerUserId'`,
    )
    expect(nullable.rows).toEqual([{ is_nullable: 'NO' }])
    const oldIndex = await client.query(
      `SELECT count(*)::int AS count FROM pg_indexes WHERE tablename = 'collections' AND indexname = 'idx_collections_name'`,
    )
    expect(oldIndex.rows[0]).toEqual({ count: 0 })
    const newIndex = await client.query(
      `SELECT count(*)::int AS count FROM pg_indexes WHERE tablename = 'collections' AND indexname = 'idx_collections_owner_name'`,
    )
    expect(newIndex.rows[0]).toEqual({ count: 1 })

    await expect(
      client.query(
        `INSERT INTO "collections" ("id","ownerUserId","name","repoIds","order","createdAt","updatedAt") VALUES (3,1,'alpha','[]'::jsonb,0,1,1)`,
      ),
    ).rejects.toThrow()
    await client.query(
      `INSERT INTO "collections" ("id","ownerUserId","name","repoIds","order","createdAt","updatedAt") VALUES (4,2,'Alpha','[]'::jsonb,0,1,1)`,
    )
  } finally {
    await client.end()
  }
})

it('fails closed when collections exist without an active superadmin', async () => {
  const client = await openClient('collection_owner_orphan')
  try {
    await client.query(preMigrationSchema)
    await client.query(
      `INSERT INTO "users" ("id","status","isSuperAdmin") VALUES (1,'active',false)`,
    )
    await client.query(
      `INSERT INTO "collections" ("id","name","repoIds","order","createdAt","updatedAt") VALUES (1,'Orphan','[]'::jsonb,0,1,1)`,
    )

    await expect(client.query(migrationSql)).rejects.toThrow()

    const column = await client.query(
      `SELECT count(*)::int AS count FROM information_schema.columns WHERE table_name = 'collections' AND column_name = 'ownerUserId'`,
    )
    expect(column.rows[0]).toEqual({ count: 0 })
    const oldIndex = await client.query(
      `SELECT count(*)::int AS count FROM pg_indexes WHERE tablename = 'collections' AND indexname = 'idx_collections_name'`,
    )
    expect(oldIndex.rows[0]).toEqual({ count: 1 })
  } finally {
    await client.end()
  }
})
