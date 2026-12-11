import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Client, type QueryResultRow } from 'pg'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { teams } from '../../src/db/schema.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required for PostgreSQL tests`)
  return value
}

function databaseUrl(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${databaseName}`
  return url.toString()
}

export interface TestDatabase {
  readonly databaseName: string
  readonly appUrl: string
  drop(): Promise<void>
}

export async function createTestDatabase(prefix: string): Promise<TestDatabase> {
  // PostgreSQL 标识符上限 63 字节：前缀过长时随机后缀会被截断掉，让不同用例落到同一个
  // 长达 63 字符的库名上；上一次异常退出留下的库会让这一次 CREATE DATABASE 直接失败。
  // 先按上限裁短前缀，保证随机后缀完整保留。
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const databaseName = `${prefix.slice(0, 63 - suffix.length - 1)}_${suffix}`
  if (!/^[a-z][a-z0-9_]+$/.test(databaseName)) throw new Error('Invalid test database name')
  const adminUrl = required('PG_DATABASE_URL')
  const appBaseUrl = required('PG_APP_DATABASE_URL')
  const appRole = new URL(appBaseUrl).username
  const admin = new Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`CREATE DATABASE "${databaseName}" OWNER "${appRole}"`)
  await admin.end()
  return {
    databaseName,
    appUrl: databaseUrl(appBaseUrl, databaseName),
    async drop() {
      const cleanup = new Client({ connectionString: adminUrl })
      await cleanup.connect()
      try {
        const deadline = Date.now() + 1_000
        let connectionCount = 0
        do {
          const result = await cleanup.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [databaseName],
          )
          connectionCount = result.rows[0]?.count ?? 0
          if (connectionCount === 0) break
          await new Promise((resolve) => setTimeout(resolve, 5))
        } while (Date.now() < deadline)
        if (connectionCount > 0)
          await cleanup.query(
            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [databaseName],
          )
        await cleanup.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
      } finally {
        await cleanup.end()
      }
    },
  }
}

/** createDatabase 在构造时读池上限，所以只需在开库前后临时设置环境变量。 */
async function openDatabaseWithPoolMax(
  url: string,
  poolMax: number | undefined,
): Promise<ServerDatabase> {
  if (poolMax === undefined) return await openDatabase(url)
  const previous = process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
  process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX = String(poolMax)
  try {
    return await openDatabase(url)
  } finally {
    if (previous === undefined) delete process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
    else process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX = previous
  }
}

export interface OpenTestDatabase extends TestDatabase {
  readonly database: ServerDatabase
  readonly client: Client
  /** 迁移后种下的默认团队（owner=1）；测试插入 repo/task 不显式给 teamId 时用它。 */
  readonly defaultTeamId: number
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<T[]>
  one<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<T | undefined>
  syncIdentities(): Promise<void>
  cleanup(): Promise<void>
}

/** 直接 openDatabase 的测试用：种默认团队并把 repo/task teamId 列默认到它。 */
export async function seedTestTeamDefaults(
  database: ServerDatabase,
  ownerUserId = 1,
): Promise<number> {
  const [defaultTeam] = await database.orm
    .insert(teams)
    .values({
      ownerUserId,
      name: 'test-default',
      description: 'fixture default team',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .returning({ id: teams.id })
  if (!defaultTeam) throw new Error('Default test team insert returned no row')
  const defaultTeamId = Number(defaultTeam.id)
  await database.orm.execute(
    sql.raw(`ALTER TABLE "repos" ALTER COLUMN "teamId" SET DEFAULT ${defaultTeamId}`),
  )
  await database.orm.execute(
    sql.raw(`ALTER TABLE "tasks" ALTER COLUMN "teamId" SET DEFAULT ${defaultTeamId}`),
  )
  // 大量既有夹具直接 INSERT tasks 不带 timezone（早于 0005 删除 default）。测试库补回这一列，
  // 让它们聚焦各自行为；生产迁移 0005 已删除 default，产品的 create / replace / 继任 / self-test
  // 都显式写时区。
  await database.orm.execute(
    sql.raw(`ALTER TABLE "tasks" ALTER COLUMN "timezone" SET DEFAULT 'UTC'`),
  )
  return defaultTeamId
}

/**
 * 测试专用：sessions 的 teamId / ownerUserId / repoId 是生产代码插入时显式写入的（NOT NULL）。
 * 大量既有夹具直接 INSERT 不带这三列，这里装一个 BEFORE INSERT 触发器，按 taskId / computerId
 * 从 tasks / computers 推导（与生产写入同源）。生产库没有这个触发器，所以生产侧漏写仍会在插入时
 * 直接失败；新增的 ws-global-event-visibility 集成测试另外断言生产路径确实写入了三列。
 */
export async function installTestSessionScopeFill(database: ServerDatabase): Promise<void> {
  await database.orm.execute(
    sql.raw(`
    CREATE OR REPLACE FUNCTION test_fill_session_scope() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."teamId" IS NULL OR NEW."ownerUserId" IS NULL OR NEW."repoId" IS NULL THEN
        SELECT t."teamId", t."repoId", c."ownerUserId"
          INTO NEW."teamId", NEW."repoId", NEW."ownerUserId"
          FROM "tasks" t, "computers" c
         WHERE t."id" = NEW."taskId" AND c."id" = NEW."computerId";
      END IF;
      -- 有些夹具只插「裸会话」（没有对应 task/computer 行）来验证投影/对账逻辑。
      -- 这类行不属于任何真实作用域，用 0 占位：永远不会匹配任何可见团队/库/用户，
      -- 也就是这些行不会产生任何全局事件投递。生产库没有这个触发器，不受影响。
      NEW."teamId" := COALESCE(NEW."teamId", 0);
      NEW."ownerUserId" := COALESCE(NEW."ownerUserId", 0);
      NEW."repoId" := COALESCE(NEW."repoId", 0);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER test_fill_session_scope BEFORE INSERT ON "sessions"
      FOR EACH ROW EXECUTE FUNCTION test_fill_session_scope();
  `),
  )
}

/**
 * 测试可以按主机版形态（单连接）开库：Android 主机版的 PGlite 只有 1 个连接
 * （`pglite-server.ts` 的 MAX_CONNECTIONS），Server 的池上限也被钉成 1。
 * 事务内再走池查询这种缺陷只有在这个形态下才会暴露，所以需要能用同样形态跑用例。
 */
export async function openTestDatabase(
  prefix: string,
  options: { poolMax?: number } = {},
): Promise<OpenTestDatabase> {
  const target = await createTestDatabase(prefix)
  let database: ServerDatabase | undefined
  let client: Client | undefined
  try {
    database = await openDatabaseWithPoolMax(target.appUrl, options.poolMax)
    const defaultTeamId = await seedTestTeamDefaults(database)
    await installTestSessionScopeFill(database)
    // 可见集缓存按 userId 进程内共享；每个测试库开始前清空，避免跨用例串扰。
    clearRepoVisibilityCache()
    client = new Client({ connectionString: target.appUrl })
    await client.connect()
    return {
      ...target,
      database,
      client,
      defaultTeamId,
      async query<T extends QueryResultRow = QueryResultRow>(
        text: string,
        values: readonly unknown[] = [],
      ) {
        return (await client.query<T>(text, [...values])).rows
      },
      async one<T extends QueryResultRow = QueryResultRow>(
        text: string,
        values: readonly unknown[] = [],
      ) {
        return (await client.query<T>(text, [...values])).rows[0]
      },
      async syncIdentities() {
        await client.query(`
          DO $$
          DECLARE
            identity_column record;
            maximum_id bigint;
            sequence_name text;
          BEGIN
            FOR identity_column IN
              SELECT table_name, column_name
              FROM information_schema.columns
              WHERE table_schema = current_schema()
                AND identity_generation IS NOT NULL
            LOOP
              EXECUTE format(
                'SELECT max(%I) FROM %I',
                identity_column.column_name,
                identity_column.table_name
              ) INTO maximum_id;
              sequence_name := pg_get_serial_sequence(
                format('%I.%I', current_schema(), identity_column.table_name),
                identity_column.column_name
              );
              IF sequence_name IS NOT NULL THEN
                PERFORM setval(sequence_name, COALESCE(maximum_id, 1), maximum_id IS NOT NULL);
              END IF;
            END LOOP;
          END $$;
        `)
      },
      async cleanup() {
        await client.end()
        await database.close()
        await target.drop()
      },
    }
  } catch (error) {
    if (client) await client.end().catch(() => undefined)
    if (database) await database.close().catch(() => undefined)
    await target.drop()
    throw error
  }
}
