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

async function migrationsThrough(maxIdx: number): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-base02-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory))
    if (/^\d{4}_.+\.sql$/.test(filename))
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx <= maxIdx)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('creates repoMembers / repos owner+agentIds / computers NOT NULL on a fresh PostgreSQL 17 database', async () => {
  const target = await createTestDatabase('beecodeai_base02_fresh')
  databases.push(target)
  const database = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const ownerColumn = await client.query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema='public' AND table_name='computers' AND column_name='ownerUserId'`,
    )
    expect(ownerColumn.rows).toEqual([{ is_nullable: 'NO' }])

    const repoColumns = await client.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_schema='public' AND table_name='repos'
         AND column_name IN ('ownerUserId','agentIds') ORDER BY column_name`,
    )
    expect(repoColumns.rows).toEqual([
      { column_name: 'agentIds', is_nullable: 'NO' },
      { column_name: 'ownerUserId', is_nullable: 'YES' },
    ])

    // repoMembers 必须单列 id 主键（非复合），且 (repoId,userId) 是唯一索引。
    const pk = await client.query<{ column_name: string }>(
      `SELECT a.attname AS column_name
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       WHERE i.indrelid = 'public."repoMembers"'::regclass AND i.indisprimary`,
    )
    expect(pk.rows.map((row) => row.column_name)).toEqual(['id'])
    const unique = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname='public' AND tablename='repoMembers' AND indexname='idx_repoMembers_repo_user'`,
    )
    expect(unique.rows).toHaveLength(1)
    expect(unique.rows[0]?.indexdef).toContain('UNIQUE')
    expect(unique.rows[0]?.indexdef).toContain('("repoId", "userId")')

    const roleCheck = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conname = 'repoMembers_role'`,
    )
    expect(roleCheck.rows).toHaveLength(1)
    const agentCheck = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conname = 'repos_agentIds_shape'`,
    )
    expect(agentCheck.rows).toHaveLength(1)

    await client.query(
      `INSERT INTO "users" ("email","displayName","status","passwordHash","createdAt","updatedAt")
       VALUES ('fresh@example.test','Fresh','active','hash',1,1)`,
    )
    await client.query(
      `INSERT INTO "repos" ("name","repoType","createdAt","updatedAt") VALUES ('R','git',1,1)`,
    )
    await client.query(
      `INSERT INTO "repoMembers" ("repoId","userId","role","createdAt","updatedAt") VALUES (1,1,'maintainer',1,1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "repoMembers" ("repoId","userId","role","createdAt","updatedAt") VALUES (1,1,'member',1,1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await expect(
      client.query(
        `INSERT INTO "repoMembers" ("repoId","userId","role","createdAt","updatedAt") VALUES (1,2,'owner',1,1)`,
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      client.query(`UPDATE "repos" SET "agentIds" = '[0]'::jsonb WHERE "id" = 1`),
    ).rejects.toMatchObject({ code: '23514' })
  } finally {
    await client.end()
    await database.close()
  }
})

it('upgrades a real 0031 database: guard backfills orphan computer then enforces NOT NULL', async () => {
  const target = await createTestDatabase('beecodeai_base02_upgrade')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await migrationsThrough(31),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(
      `INSERT INTO "users" ("id","email","displayName","status","passwordHash","createdAt","updatedAt")
       VALUES (1,'owner@example.test','Owner','active','hash',1,1)`,
    )
    await baseline.query(
      `INSERT INTO "computers" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (1,NULL,'C',1,1)`,
    )
    await baseline.query(
      `INSERT INTO "repos" ("id","name","repoType","createdAt","updatedAt") VALUES (1,'Legacy','git',1,1)`,
    )
  } finally {
    await baseline.end()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const computer = await client.query<{ ownerUserId: number }>(
      `SELECT "ownerUserId" FROM "computers" WHERE "id" = 1`,
    )
    expect(computer.rows).toEqual([{ ownerUserId: 1 }])
    const applied = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "__drizzle_migrations"`,
    )
    expect(applied.rows[0]?.count).toBe(40)
    await expect(
      client.query(
        `INSERT INTO "computers" ("ownerUserId","name","createdAt","updatedAt") VALUES (NULL,'no-owner',1,1)`,
      ),
    ).rejects.toMatchObject({ code: '23502' })
    // 存量 Repo 保持 NULL owner、空 agentIds。
    const repo = await client.query<{ ownerUserId: number | null; agentIds: number[] }>(
      `SELECT "ownerUserId","agentIds" FROM "repos" WHERE "id" = 1`,
    )
    expect(repo.rows).toEqual([{ ownerUserId: null, agentIds: [] }])
  } finally {
    await client.end()
    await upgraded.close()
  }
})
