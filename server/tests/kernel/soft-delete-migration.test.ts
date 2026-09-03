import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0016_soft-delete-cleanup.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

it('adds Credential soft delete and removes the migrated Provider env column', async () => {
  const target = await createTestDatabase('beecodeai_soft_delete')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await client.query(`
      CREATE TABLE "credentials" (
        "id" integer PRIMARY KEY,
        "name" text NOT NULL,
        "description" text NOT NULL DEFAULT '',
        "instructions" text NOT NULL DEFAULT '',
        "envText" text NOT NULL DEFAULT '',
        "createdAt" bigint NOT NULL,
        "updatedAt" bigint NOT NULL
      );
      CREATE UNIQUE INDEX "idx_credentials_name" ON "credentials" (lower("name"));
      CREATE TABLE "credentialFiles" (
        "id" integer PRIMARY KEY,
        "credentialId" integer NOT NULL REFERENCES "credentials"("id") ON DELETE CASCADE,
        "filename" text NOT NULL,
        "content" text NOT NULL,
        "sizeBytes" integer NOT NULL,
        "createdAt" bigint NOT NULL,
        "updatedAt" bigint NOT NULL
      );
      CREATE TABLE "modelProviders" (
        "id" integer PRIMARY KEY,
        "name" text NOT NULL,
        "env" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "apiKey" text NOT NULL DEFAULT '',
        "anthropicUrl" text,
        "openaiUrl" text,
        "isSupportResponsesApi" boolean NOT NULL DEFAULT false,
        "models" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "order" integer,
        "deletedAt" bigint,
        "createdAt" bigint NOT NULL,
        "updatedAt" bigint NOT NULL
      );
      INSERT INTO "credentials" ("id","name","createdAt","updatedAt") VALUES (1,'Same',1,1),(2,'Other',1,1);
      INSERT INTO "credentialFiles" ("id","credentialId","filename","content","sizeBytes","createdAt","updatedAt")
      VALUES (10,1,'token.txt','secret',6,1,1);
    `)
    await client.query(migrationSql)

    const columns = await client.query<{ table_name: string; column_name: string }>(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('credentials', 'modelProviders')
      ORDER BY table_name, column_name
    `)
    expect(columns.rows).toContainEqual({ table_name: 'credentials', column_name: 'deletedAt' })
    expect(columns.rows).not.toContainEqual({ table_name: 'modelProviders', column_name: 'env' })

    const fileColumns = await client.query<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'credentialFiles'
      ORDER BY ordinal_position
    `)
    expect(fileColumns.rows.map((row) => row.column_name)).toEqual([
      'id',
      'credentialId',
      'filename',
      'content',
      'sizeBytes',
      'createdAt',
      'updatedAt',
    ])
    const files = await client.query('SELECT * FROM "credentialFiles"')
    expect(files.rows).toEqual([
      {
        id: 10,
        credentialId: 1,
        filename: 'token.txt',
        content: 'secret',
        sizeBytes: 6,
        createdAt: '1',
        updatedAt: '1',
      },
    ])

    await expect(
      client.query(
        'INSERT INTO "credentials" ("id","name","createdAt","updatedAt") VALUES (3,\'same\',1,1)',
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query('UPDATE "credentials" SET "deletedAt"=2 WHERE "id"=1')
    await client.query(
      'INSERT INTO "credentials" ("id","name","createdAt","updatedAt") VALUES (3,\'same\',1,1)',
    )
  } finally {
    await client.end()
  }
})
