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

/** 复制 0035 之前的迁移链（含 _journal.json），用于构造真实存量库。 */
async function migrationsBeforeSuperadmin(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-superadmin-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && filename !== '0035_superadmin.sql')
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx < 35)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('creates isSuperAdmin NOT NULL DEFAULT false on a fresh database', async () => {
  const target = await createTestDatabase('beecodeai_superadmin_fresh')
  databases.push(target)
  const database = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const column = await client.query<{ is_nullable: string; column_default: string | null }>(`
      SELECT is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'isSuperAdmin'
    `)
    expect(column.rows).toHaveLength(1)
    expect(column.rows[0]?.is_nullable).toBe('NO')
    expect(column.rows[0]?.column_default).toBe('false')
    const rows = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM "users"')
    expect(rows.rows[0]?.count).toBe(0)
  } finally {
    await client.end()
    await database.close()
  }
})

it('promotes the earliest active user and leaves disabled users alone on an existing database', async () => {
  const target = await createTestDatabase('beecodeai_superadmin_upgrade')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await migrationsBeforeSuperadmin(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(`
      INSERT INTO "users" ("id","email","displayName","status","passwordHash","createdAt","updatedAt") VALUES
      (1,'oldest-disabled@example.test','Oldest disabled','disabled','hash',1,1),
      (2,'earliest-active@example.test','Earliest active','active','hash',2,2),
      (3,'later-active@example.test','Later active','active','hash',3,3)
    `)
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const rows = await client.query<{ id: number; isSuperAdmin: boolean; status: string }>(
      'SELECT "id", "isSuperAdmin", "status" FROM "users" ORDER BY "id"',
    )
    expect(rows.rows).toEqual([
      { id: 1, isSuperAdmin: false, status: 'disabled' },
      { id: 2, isSuperAdmin: true, status: 'active' },
      { id: 3, isSuperAdmin: false, status: 'active' },
    ])
  } finally {
    await client.end()
    await upgraded.close()
  }
})
