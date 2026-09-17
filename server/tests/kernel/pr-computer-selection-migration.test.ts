import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const temporaryDirectories: string[] = []
const migrationsDirectory = new URL('../../drizzle/', import.meta.url)

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0).reverse())
    await rm(directory, { recursive: true, force: true })
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function preSelectionMigrationsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-pr-selection-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && filename !== '0022_pr_computer_selection.sql')
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx <= 21)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('clears only legacy Git hosts and enforces the personal-selection schema on upgrade', async () => {
  const target = await createTestDatabase('beecodeai_pr_selection_upgrade')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await preSelectionMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(`
      INSERT INTO "computers" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (1,1,'C',1,1);
      INSERT INTO "repos" ("id","name","repoType","computerId","gitUrl","localPath","createdAt","updatedAt") VALUES
        (1,'Git','git',1,'https://example.test/repo.git',NULL,1,1),
        (2,'Local','local_path',1,NULL,'/workspace/repo',1,1);
    `)
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const rows = await client.query<{ id: number; computerId: number | null }>(
      `SELECT "id","computerId" FROM "repos" ORDER BY "id"`,
    )
    expect(rows.rows).toEqual([
      { id: 1, computerId: null },
      { id: 2, computerId: 1 },
    ])
    await expect(
      client.query(`UPDATE "repos" SET "computerId"=1 WHERE "id"=1`),
    ).rejects.toMatchObject({ code: '23514' })
    const preferenceColumn = await client.query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM information_schema.columns
      WHERE table_schema='public' AND table_name='users' AND column_name='lastPullRequestComputerId'
    `)
    expect(preferenceColumn.rows).toEqual([{ count: 1 }])
  } finally {
    await client.end()
    await upgraded.close()
  }
})
