import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0017_repo-empty-type.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

it('migrates Git repos without a URL to empty and removes obsolete path/setup state', async () => {
  const target = await createTestDatabase('beecodeai_repo_empty')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await client.query(`
      CREATE TABLE "repos" (
        "id" integer PRIMARY KEY,
        "repoType" text NOT NULL,
        "gitUrl" text,
        "localPath" text,
        "subdirectory" text,
        "allowInitScript" boolean NOT NULL DEFAULT false,
        "initSh" text,
        "workdirCacheJson" text,
        "updatedAt" bigint NOT NULL
      );
      INSERT INTO "repos" VALUES
        (1,'git',NULL,NULL,'daemon',true,'echo init','{}',1),
        (2,'git','   ',NULL,NULL,false,NULL,NULL,1),
        (3,'git','https://example.test/repo.git',NULL,'webapp',true,'echo init','{}',1),
        (4,'local_path',NULL,'C:\\work\\repo','legacy',true,'echo init','{}',1);
    `)
    await client.query(migrationSql)

    const result = await client.query(`
      SELECT "id","repoType","gitUrl","localPath","subdirectory","allowInitScript","initSh","workdirCacheJson"
      FROM "repos"
      ORDER BY "id"
    `)
    expect(result.rows).toEqual([
      {
        id: 1,
        repoType: 'empty',
        gitUrl: null,
        localPath: null,
        subdirectory: null,
        allowInitScript: false,
        initSh: null,
        workdirCacheJson: null,
      },
      {
        id: 2,
        repoType: 'empty',
        gitUrl: null,
        localPath: null,
        subdirectory: null,
        allowInitScript: false,
        initSh: null,
        workdirCacheJson: null,
      },
      {
        id: 3,
        repoType: 'git',
        gitUrl: 'https://example.test/repo.git',
        localPath: null,
        subdirectory: 'webapp',
        allowInitScript: true,
        initSh: 'echo init',
        workdirCacheJson: '{}',
      },
      {
        id: 4,
        repoType: 'local_path',
        gitUrl: null,
        localPath: 'C:\\work\\repo',
        subdirectory: null,
        allowInitScript: false,
        initSh: null,
        workdirCacheJson: null,
      },
    ])
  } finally {
    await client.end()
  }
})
