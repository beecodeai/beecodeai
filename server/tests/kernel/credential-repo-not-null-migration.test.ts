import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0031_credential-repo-cleanup.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

/** 0030 canonical 形状：credentials.repoId 可空 + 旧 CHECK，repos 仍带废弃 credentialIds。 */
const preMigrationSchema = `
  CREATE TABLE "credentials" (
    "id" integer PRIMARY KEY,
    "name" text NOT NULL,
    "description" text NOT NULL DEFAULT '',
    "instructions" text NOT NULL DEFAULT '',
    "envText" text NOT NULL DEFAULT '',
    "repoId" integer,
    "autoMaterialize" boolean NOT NULL DEFAULT false,
    "deletedAt" bigint,
    "createdAt" bigint NOT NULL,
    "updatedAt" bigint NOT NULL,
    CONSTRAINT "credentials_autoMaterialize_repo"
      CHECK ("autoMaterialize" = false OR "repoId" IS NOT NULL)
  );
  CREATE TABLE "repos" (
    "id" integer PRIMARY KEY,
    "name" text NOT NULL,
    "credentialIds" jsonb NOT NULL DEFAULT '[]'::jsonb
  );
  INSERT INTO "repos" VALUES (10,'owner-a','[1]'::jsonb),(20,'owner-b','[]'::jsonb);
  INSERT INTO "credentials" VALUES
    (1,'a','','','',10,true,NULL,1,1),
    (2,'b','','','TOKEN=x',20,false,999,2,2);
`

async function openClient(prefix: string) {
  const target = await createTestDatabase(prefix)
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  return client
}

it('migrates an existing canonical V6 database: repoId NOT NULL, deprecated column and CHECK removed', async () => {
  const client = await openClient('credential_repo_not_null')
  try {
    await client.query(preMigrationSchema)
    await client.query(migrationSql)

    const nullable = await client.query(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_name = 'credentials' AND column_name = 'repoId'`,
    )
    expect(nullable.rows).toEqual([{ is_nullable: 'NO' }])

    const rows = await client.query(
      'SELECT "id","repoId","autoMaterialize" FROM "credentials" ORDER BY "id"',
    )
    expect(rows.rows).toEqual([
      { id: 1, repoId: 10, autoMaterialize: true },
      { id: 2, repoId: 20, autoMaterialize: false },
    ])

    const columns = await client.query(
      `SELECT count(*)::int AS count FROM information_schema.columns
       WHERE table_name = 'repos' AND column_name = 'credentialIds'`,
    )
    expect(columns.rows[0]).toEqual({ count: 0 })

    const constraint = await client.query(
      `SELECT count(*)::int AS count FROM pg_constraint WHERE conname = 'credentials_autoMaterialize_repo'`,
    )
    expect(constraint.rows[0]).toEqual({ count: 0 })

    await expect(
      client.query(
        `INSERT INTO "credentials" ("id","name","repoId","createdAt","updatedAt") VALUES (3,'c',NULL,1,1)`,
      ),
    ).rejects.toThrow()
  } finally {
    await client.end()
  }
})

it('fails closed on a residual NULL repoId instead of silently dropping the guard', async () => {
  const client = await openClient('credential_repo_not_null_null')
  try {
    await client.query(preMigrationSchema)
    await client.query("INSERT INTO \"credentials\" VALUES (3,'c','','','',NULL,false,NULL,1,1)")

    await expect(client.query(migrationSql)).rejects.toThrow()

    const nullable = await client.query(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_name = 'credentials' AND column_name = 'repoId'`,
    )
    expect(nullable.rows).toEqual([{ is_nullable: 'YES' }])
    const columns = await client.query(
      `SELECT count(*)::int AS count FROM information_schema.columns
       WHERE table_name = 'repos' AND column_name = 'credentialIds'`,
    )
    expect(columns.rows[0]).toEqual({ count: 1 })
  } finally {
    await client.end()
  }
})
