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

async function expectHumanTables(client: Client): Promise<void> {
  const tables = await client.query<{ table_name: string }>(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN ('users', 'authSessions', 'accountActions')
    ORDER BY table_name
  `)
  expect(tables.rows.map((row) => row.table_name)).toEqual([
    'accountActions',
    'authSessions',
    'users',
  ])
}

async function currentMainMigrationsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-main-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && filename !== '0018_human_accounts.sql')
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx < 18)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('creates the Human account tables on a fresh PostgreSQL 17 database', async () => {
  const target = await createTestDatabase('beecodeai_human_fresh')
  databases.push(target)
  const database = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await expectHumanTables(client)
  } finally {
    await client.end()
    await database.close()
  }
})

it('upgrades the current main migration state through the execution identity migration', async () => {
  const target = await createTestDatabase('beecodeai_human_upgrade')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await currentMainMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    const before = await baseline.query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name IN ('users', 'authSessions', 'accountActions')
    `)
    expect(before.rows[0]?.count).toBe(0)
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    await expectHumanTables(client)
    const applied = await client.query<{ count: number }>(`
      SELECT count(*)::int AS count FROM "__drizzle_migrations"
    `)
    expect(applied.rows[0]?.count).toBe(25)
    await expect(
      client.query(`
        INSERT INTO "users" ("email","displayName","status","passwordHash","createdAt","updatedAt")
        VALUES ('UPPER@example.test','User','active','hash',1,1)
      `),
    ).rejects.toMatchObject({ code: '23514' })
  } finally {
    await client.end()
    await upgraded.close()
  }
})
