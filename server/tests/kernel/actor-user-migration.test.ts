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

/** 0061 之前的迁移链：用于构造带 'human' 存量行的真实旧库。 */
async function preRenameMigrationsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-pre-actor-user-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (!/^\d{4}_.+\.sql$/.test(filename)) continue
    if (Number(filename.slice(0, 4)) <= 60)
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx <= 60)
  await writeFile(join(directory, 'meta/_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('converts legacy human actor rows to user and rebuilds the audit check', async () => {
  const target = await createTestDatabase('beecodeai_actor_user_migration')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await preRenameMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(
      `INSERT INTO "taskEvents" ("taskId","type","authorId","authorType","authorTaskId","createdAt","content") VALUES
        (1,'comment',1,'human',NULL,1,'legacy user'),
        (1,'comment',NULL,'system',NULL,1,'system')`,
    )
    await baseline.query(
      `INSERT INTO "auditEvents" ("createdAt","actorType","actorUserId","actorAgentId","action","targetType","outcome") VALUES
        (1,'human',1,NULL,'x','y','success'),
        (1,'agent',1,1,'x','y','success'),
        (1,'anonymous',NULL,NULL,'x','y','success')`,
    )
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const taskTypes = await client.query<{ authorType: string; count: number }>(
      `SELECT "authorType", count(*)::int AS count FROM "taskEvents" GROUP BY 1 ORDER BY 1`,
    )
    expect(taskTypes.rows).toEqual([
      { authorType: 'system', count: 1 },
      { authorType: 'user', count: 1 },
    ])

    const auditTypes = await client.query<{ actorType: string; count: number }>(
      `SELECT "actorType", count(*)::int AS count FROM "auditEvents" GROUP BY 1 ORDER BY 1`,
    )
    expect(auditTypes.rows).toEqual([
      { actorType: 'agent', count: 1 },
      { actorType: 'anonymous', count: 1 },
      { actorType: 'user', count: 1 },
    ])

    await client.query(
      `INSERT INTO "auditEvents" ("createdAt","actorType","actorUserId","action","targetType","outcome") VALUES (1,'user',2,'x','y','success')`,
    )
    await expect(
      client.query(
        `INSERT INTO "auditEvents" ("createdAt","actorType","actorUserId","action","targetType","outcome") VALUES (1,'human',3,'x','y','success')`,
      ),
    ).rejects.toMatchObject({ code: '23514' })

    const applied = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "__drizzle_migrations"`,
    )
    expect(applied.rows[0]?.count).toBe(62)
  } finally {
    await client.end()
    await upgraded.close()
  }
})
