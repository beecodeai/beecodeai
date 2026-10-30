import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
      expect(migrations.rows).toEqual([{ count: 14 }])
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
      expect(migrations.rows).toEqual([{ count: 14 }])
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

  it('survives PostgreSQL terminating idle connections', async () => {
    // pg 在空闲连接被服务端断开时会在 Pool 上抛 'error' 事件；没有监听器就是进程退出。
    // 数据库重启、维护、踢连接都是日常事件，Server 必须活下来并靠下一次查询自愈。
    const target = await isolatedDatabase()
    const opened = await openDatabase(target.appUrl)
    // 没有 Pool 'error' 监听器时，这个事件会变成 uncaughtException 并终止进程。
    // 测试里先接住它，把「会不会打挂进程」变成一个明确断言。
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)
    // pg-pool 把整个 client 挂在 error 上，它的 connectionParameters 带明文口令。
    // 记日志时必须只取安全字段，否则每次 PG 重启都会把口令写进生产日志。
    const logged: string[] = []
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => void logged.push(format(...args)))
    try {
      await opened.orm.execute(sql`SELECT 1`)
      const admin = new Client({ connectionString: process.env.PG17_DATABASE_URL })
      await admin.connect()
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [target.databaseName],
        )
      } finally {
        await admin.end()
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(uncaught).toEqual([])
      expect(logged.length).toBeGreaterThan(0)
      // 用布尔断言：断言失败时不要把口令本身打进测试输出。
      const secret = decodeURIComponent(new URL(process.env.PG17_APP_DATABASE_URL ?? '').password)
      if (secret) expect(logged.join('\n').includes(secret)).toBe(false)
      // 池子自愈：下一次查询重新建连接，Server 继续可用。
      await expect(opened.orm.execute(sql`SELECT 1`)).resolves.toBeDefined()
    } finally {
      process.off('uncaughtException', onUncaught)
      errorSpy.mockRestore()
      await opened.close()
    }
  })
})
