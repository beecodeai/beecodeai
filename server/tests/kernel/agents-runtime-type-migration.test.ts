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
  for (const directory of temporaryDirectories.splice(0).reverse()) {
    await rm(directory, { recursive: true, force: true })
  }
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function preDropMigrationsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-agents-runtime-type-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && filename !== '0027_smooth_masked_marvel.sql') {
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
    }
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx <= 26)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

async function runtimeTypeConstraint(client: Client): Promise<unknown[]> {
  const result = await client.query(`
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = '"agents"'::regclass AND conname = 'agents_runtimeType'
  `)
  return result.rows
}

it('drops the agents runtimeType check constraint when upgrading an existing database', async () => {
  const target = await createTestDatabase('beecodeai_agents_runtime_type_upgrade')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await preDropMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    expect(await runtimeTypeConstraint(baseline)).toHaveLength(1)
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    expect(await runtimeTypeConstraint(client)).toHaveLength(0)
    await client.query(`
      INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt")
      VALUES (1,'Agent',1,'deepseekharness',1,1)
    `)
  } finally {
    await client.end()
    await upgraded.close()
  }
})
