import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import {
  databasePoolConfig,
  openDatabase,
  resolveServerDatabaseUrl,
} from '../../src/db/database.js'
import { inspectCanonicalSchema } from '../../src/db/schema-introspection.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function isolatedDatabase() {
  const target = await createTestDatabase('beecodeai_t541_kernel')
  databases.push(target)
  return target
}

describe('PostgreSQL database kernel', () => {
  it('bounds PostgreSQL pool connection, query, lock, and idle waits', () => {
    const previous = process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
    delete process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
    try {
      expect(databasePoolConfig('postgresql://app@example.test/beecodeai')).toMatchObject({
        max: 5,
        connectionTimeoutMillis: 10_000,
        statement_timeout: 30_000,
        lock_timeout: 10_000,
        idleTimeoutMillis: 30_000,
        idle_in_transaction_session_timeout: 30_000,
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
      else process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX = previous
    }
  })

  it('requires the production database URL', () => {
    const previous = process.env.BEECODEAI_SERVER_DATABASE_URL
    delete process.env.BEECODEAI_SERVER_DATABASE_URL
    try {
      expect(() => resolveServerDatabaseUrl()).toThrow('BEECODEAI_SERVER_DATABASE_URL is required')
    } finally {
      if (previous !== undefined) process.env.BEECODEAI_SERVER_DATABASE_URL = previous
    }
  })

  it('migrates a fresh PostgreSQL 17 database with quoted camelCase schema', async () => {
    const target = await isolatedDatabase()
    const database = await openDatabase(target.appUrl)
    try {
      const version = await database.orm.execute<{ major: number }>(
        sql`SELECT current_setting('server_version_num')::integer / 10000 AS major`,
      )
      expect(version.rows).toEqual([{ major: 17 }])

      const schema = await inspectCanonicalSchema(database.orm)
      expect(schema.tables).toContain('taskEvents')
      expect(schema.tables).toContain('searchOutbox')
      expect(schema.tables).toContain('searchRebuilds')
      expect(schema.tables).toContain('memoryEntries')
      expect(schema.columns.memoryEntries).toContain('tokenCount')
      expect(schema.columns.users).toContain('lastPullRequestComputerId')
      expect(schema.columns.taskEvents).toContain('taskId')
      expect(schema.columns.repos).toContain('localPath')
      expect(schema.columns.repos).toContain('giteaRepoName')
      expect(schema.columns.repos).toContain('giteaSyncError')
      expect(schema.columns.teams).toContain('giteaTeamId')
      expect(schema.columns.teams).toContain('giteaTeamName')
      // 旧记忆机制已随 0052 删除（负向断言即 drop 的验收证据）。
      expect(schema.tables).not.toContain('memories')
      expect(schema.tables).not.toContain('memoryPools')
      expect(schema.tables).not.toContain('memoryReinforces')
      expect(schema.columns.agents).not.toContain('memoryPoolId')
      expect(schema.columns.computers).not.toContain('daemonEndpoint')
      expect(schema.columns.tasks).not.toContain('isPinned')
      expect(schema.foreignKeys).toEqual([])

      const workdirCacheColumn = await database.orm.execute<{ dataType: string }>(sql`
        SELECT data_type AS "dataType"
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'repos'
          AND column_name = 'workdirCacheJson'
      `)
      expect(workdirCacheColumn.rows).toEqual([{ dataType: 'text' }])
    } finally {
      await database.close()
    }
  })

  it('serializes concurrent migrations and can reopen the migrated database', async () => {
    const target = await isolatedDatabase()
    const [first, second] = await Promise.all([
      openDatabase(target.appUrl),
      openDatabase(target.appUrl),
    ])
    await Promise.all([first.close(), second.close()])

    const reopened = await openDatabase(target.appUrl)
    try {
      const migrations = await reopened.orm.execute<{ count: number }>(
        sql`SELECT count(*)::integer AS count FROM "__drizzle_migrations"`,
      )
      expect(migrations.rows).toEqual([{ count: 10 }])
    } finally {
      await reopened.close()
    }
  })

  it('openDatabase({ migrate: false }) skips migrations; the default applies them', async () => {
    const target = await isolatedDatabase()
    const noMigrate = await openDatabase(target.appUrl, { migrate: false })
    try {
      const table = await noMigrate.orm.execute<{ name: string | null }>(
        sql`SELECT to_regclass('public.__drizzle_migrations')::text AS name`,
      )
      expect(table.rows).toEqual([{ name: null }])
    } finally {
      await noMigrate.close()
    }
    const migrated = await openDatabase(target.appUrl)
    try {
      const migrations = await migrated.orm.execute<{ count: number }>(
        sql`SELECT count(*)::integer AS count FROM "__drizzle_migrations"`,
      )
      expect(migrations.rows).toEqual([{ count: 10 }])
    } finally {
      await migrated.close()
    }
  })

  it('upgrades a database that already has git/local_path/empty repos', async () => {
    const target = await isolatedDatabase()
    const migrationsFolder = new URL('../../drizzle', import.meta.url).pathname
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    ) as { entries: Array<{ tag: string }> }
    const previousEntries = journal.entries.slice(0, -1)
    const temp = mkdtempSync(join(tmpdir(), 'drizzle-upgrade-'))
    try {
      mkdirSync(join(temp, 'meta'), { recursive: true })
      for (const entry of previousEntries)
        copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(temp, `${entry.tag}.sql`))
      writeFileSync(
        join(temp, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: previousEntries }),
      )

      const client = new Client({ connectionString: target.appUrl })
      await client.connect()
      try {
        await migrate(drizzle(client), {
          migrationsFolder: temp,
          migrationsSchema: 'public',
          migrationsTable: '__drizzle_migrations',
        })
        const now = Date.now()
        const team = await client.query<{ id: number }>(
          `INSERT INTO "teams" ("ownerUserId","name","agentIds","isSystem","createdAt","updatedAt")
           VALUES (1,'upgrade-team','[]'::jsonb,false,$1,$1) RETURNING "id"`,
          [now],
        )
        const teamId = team.rows[0]?.id
        if (!teamId) throw new Error('team insert failed')
        await client.query(
          `INSERT INTO "repos" ("teamId","name","repoType","computerId","gitUrl","branch","createdAt","updatedAt") VALUES
           ($1,'upgrade-git','git',NULL,'https://example.test/git.git','main',$2,$2),
           ($1,'upgrade-local','local_path',42,NULL,NULL,$2,$2),
           ($1,'upgrade-empty','empty',NULL,NULL,NULL,$2,$2)`,
          [teamId, now],
        )
      } finally {
        await client.end()
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }

    const migrated = await openDatabase(target.appUrl)
    await migrated.close()

    const verify = new Client({ connectionString: target.appUrl })
    await verify.connect()
    try {
      const columns = await verify.query<{ tableName: string; columnName: string }>(
        `SELECT table_name AS "tableName", column_name AS "columnName"
         FROM information_schema.columns
         WHERE table_schema='public' AND table_name IN ('repos','teams')
           AND column_name LIKE 'gitea%'
         ORDER BY table_name, column_name`,
      )
      expect(columns.rows).toEqual([
        { tableName: 'repos', columnName: 'giteaRepoId' },
        { tableName: 'repos', columnName: 'giteaRepoName' },
        { tableName: 'repos', columnName: 'giteaSyncError' },
        { tableName: 'teams', columnName: 'giteaSyncError' },
        { tableName: 'teams', columnName: 'giteaTeamId' },
        { tableName: 'teams', columnName: 'giteaTeamName' },
      ])

      const kept = await verify.query<{ name: string; repoType: string }>(
        `SELECT "name","repoType" FROM "repos" WHERE "name" LIKE 'upgrade-%' ORDER BY "name"`,
      )
      expect(kept.rows).toEqual([
        { name: 'upgrade-empty', repoType: 'empty' },
        { name: 'upgrade-git', repoType: 'git' },
        { name: 'upgrade-local', repoType: 'local_path' },
      ])

      const team = await verify.query<{ id: number }>(
        `SELECT "id" FROM "teams" WHERE "name"='upgrade-team'`,
      )
      const teamId = team.rows[0]?.id
      if (!teamId) throw new Error('upgrade team missing')

      await verify.query(
        `INSERT INTO "repos" ("teamId","name","repoType","gitUrl","branch","createdAt","updatedAt")
         VALUES ($1,'upgrade-builtin-creating','builtin_gitea',NULL,'main',$2,$2)`,
        [teamId, Date.now()],
      )
      await verify.query(
        `INSERT INTO "repos" ("teamId","name","repoType","gitUrl","branch","giteaRepoId","giteaRepoName","createdAt","updatedAt")
         VALUES ($1,'upgrade-builtin-ready','builtin_gitea','https://gitea.test/org/upgrade-builtin-ready-9.git','main',9,'upgrade-builtin-ready-9',$2,$2)`,
        [teamId, Date.now()],
      )

      await expect(
        verify.query(
          `INSERT INTO "repos" ("teamId","name","repoType","gitUrl","branch","createdAt","updatedAt")
           VALUES ($1,'upgrade-bad-giturl','builtin_gitea','https://gitea.test/org/x.git','main',$2,$2)`,
          [teamId, Date.now()],
        ),
      ).rejects.toMatchObject({ code: '23514' })
      await expect(
        verify.query(`UPDATE "repos" SET "giteaSyncError"='boom' WHERE "name"='upgrade-git'`),
      ).rejects.toMatchObject({ code: '23514' })
      await expect(
        verify.query(
          `INSERT INTO "repos" ("teamId","name","repoType","gitUrl","branch","giteaRepoId","giteaRepoName","createdAt","updatedAt")
           VALUES ($1,'upgrade-dup','builtin_gitea','https://gitea.test/org/dup.git','main',9,'dup',$2,$2)`,
          [teamId, Date.now()],
        ),
      ).rejects.toMatchObject({ code: '23505' })
    } finally {
      await verify.end()
    }
  })
})
