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

/** 复制 0038 之前的迁移链（含 _journal.json），用于构造真实存量库。 */
async function migrationsBeforeCleanerWatermark(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-cleaner-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && !filename.startsWith('0038_'))
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx < 38)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('adds a nullable cleanedAt watermark to an existing database', async () => {
  const target = await createTestDatabase('beecodeai_cleaner_watermark')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await migrationsBeforeCleanerWatermark(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(
      `INSERT INTO "tasks" ("id","repoId","title","status","createdAt","updatedAt","closedAt") VALUES (1,1,'Old','closed',1,1,10)`,
    )
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const column = await client.query<{ is_nullable: string; data_type: string }>(`
      SELECT is_nullable, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tasks' AND column_name = 'cleanedAt'
    `)
    expect(column.rows).toEqual([{ is_nullable: 'YES', data_type: 'bigint' }])
    const row = await client.query<{ cleanedAt: string | null }>(
      'SELECT "cleanedAt" FROM "tasks" WHERE "id"=1',
    )
    expect(row.rows).toEqual([{ cleanedAt: null }])
    const applied = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "__drizzle_migrations"',
    )
    expect(applied.rows[0]?.count).toBe(43)
  } finally {
    await client.end()
    await upgraded.close()
  }
})
