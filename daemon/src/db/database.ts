import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { getBeecodeaiDir, getEnv, getEnvSuffix, isDevEnv, isProductionPath } from '../env-config'
import * as schema from './schema'

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

/** v1 基线：接入器本机断点表（身份、进度、运行环境绑定）。历史库以它的哈希作为已应用标记。 */
const CHECKPOINT_V1_DDL = `CREATE TABLE sessionCheckpoints (
  sessionId INTEGER PRIMARY KEY NOT NULL,
  taskId INTEGER,
  agentId INTEGER,
  runtimeType TEXT,
  runtimeSessionId TEXT,
  lastConsumedEventId INTEGER DEFAULT 0 NOT NULL,
  CONSTRAINT sessionCheckpointsCursorNonNegative CHECK (lastConsumedEventId >= 0)
)`
/** v2：记录该会话在服务端的 createdAt，用于判断本机数据是否属于当前会话（可空，老数据为 null）。 */
const CHECKPOINT_V2_SQL = 'ALTER TABLE sessionCheckpoints ADD COLUMN sessionCreatedAt INTEGER'
const CHECKPOINT_INDEX_DDL = `CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique
  ON sessionCheckpoints (runtimeType, runtimeSessionId)
  WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL`
const ALLOWED_TABLES = new Set(['__drizzle_migrations', 'sessionCheckpoints'])
const ALLOWED_INDEXES = new Set(['sessionCheckpointsRuntimeIdentityUnique'])
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const BASELINE_HASH = sha256(`${CHECKPOINT_V1_DDL};${CHECKPOINT_INDEX_DDL}`)
const CHECKPOINT_V2_HASH = sha256(CHECKPOINT_V2_SQL)
/**
 * 有序迁移表：只前进，不降级。索引与哈希一一对应，历史库的 baseline 哈希必须能认出 v1。
 * 新增一列就在末尾追加一项，不要改已有项（改哈希会让已有库对不上）。
 */
const MIGRATIONS: ReadonlyArray<{ hash: string; apply(sqlite: Database): void }> = [
  {
    hash: BASELINE_HASH,
    apply(sqlite) {
      sqlite.exec(`
        ${CHECKPOINT_V1_DDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')};
        ${CHECKPOINT_INDEX_DDL.replace('CREATE UNIQUE INDEX ', 'CREATE UNIQUE INDEX IF NOT EXISTS ')};
      `)
    },
  },
  {
    hash: CHECKPOINT_V2_HASH,
    apply(sqlite) {
      sqlite.exec(CHECKPOINT_V2_SQL)
    },
  },
]

/** 迁移哈希序列：测试用它构造「已按正确链路迁移过」的历史库，避免复制 DDL 造成漂移。 */
export const MIGRATION_HASHES: readonly string[] = MIGRATIONS.map((migration) => migration.hash)

let db: DrizzleDb | null = null
let lastHealthCheck = 0
const HEALTH_CHECK_INTERVAL = 30_000

export function resolveDbPath(): { dataDir: string; dbPath: string } {
  const envPath = process.env.BEECODEAI_DB_PATH
  const env = getEnv()
  if (envPath) {
    if (isDevEnv() && isProductionPath(envPath)) {
      console.error(
        `[database] 拒绝启动: BEECODEAI_ENV=${env} 但 BEECODEAI_DB_PATH 指向生产路径 ${envPath}`,
      )
      process.exit(1)
    }
    return { dataDir: dirname(envPath), dbPath: envPath }
  }
  const dataDir = getBeecodeaiDir()
  const suffix = getEnvSuffix()
  return { dataDir, dbPath: join(dataDir, `beecodeai${suffix}.db`) }
}

function createConnection(): Database {
  const { dataDir, dbPath } = resolveDbPath()
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })
  const sqlite = new Database(dbPath, { strict: true })
  sqlite.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    PRAGMA wal_autocheckpoint = 1000;
  `)
  return sqlite
}

function userObjects(
  sqlite: Database,
): Array<{ type: string; name: string; tbl_name: string; sql: string | null }> {
  return sqlite
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>
}

interface TableColumn {
  cid: number
  name: string
  type: string
  notnull: 0 | 1
  dflt_value: string | null
  pk: number
}

function tableColumns(sqlite: Database, table: string): TableColumn[] {
  return sqlite.prepare(`PRAGMA table_info("${table}")`).all() as TableColumn[]
}

function normalizedSql(sql: string | null): string {
  return (sql ?? '')
    .replace(/["`[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function assertMigrationMetadata(sqlite: Database, objects: ReturnType<typeof userObjects>): void {
  if (!objects.some((object) => object.type === 'table' && object.name === '__drizzle_migrations'))
    return
  const columns = tableColumns(sqlite, '__drizzle_migrations')
  const expected = [
    { name: 'id', type: 'INTEGER', notnull: 0, pk: 1 },
    { name: 'hash', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'createdAt', type: 'INTEGER', notnull: 1, pk: 0 },
  ]
  if (
    columns.length !== expected.length ||
    columns.some((column, index) => {
      const wanted = expected[index]
      return (
        !wanted ||
        column.name !== wanted.name ||
        column.type.toUpperCase() !== wanted.type ||
        column.notnull !== wanted.notnull ||
        column.pk !== wanted.pk
      )
    })
  )
    throw new Error(`Invalid __drizzle_migrations definition: ${JSON.stringify(columns)}`)
}

function assertCheckpointDefinition(
  sqlite: Database,
  objects: ReturnType<typeof userObjects>,
): void {
  const table = objects.find(
    (object) => object.type === 'table' && object.name === 'sessionCheckpoints',
  )
  if (!table) return
  const columns = tableColumns(sqlite, 'sessionCheckpoints')
  // 当前版本（v2）的精确列集合：多一列少一列都 fail closed，避免未知结构被当成可用。
  const expected = [
    { name: 'sessionId', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 },
    { name: 'taskId', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'agentId', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'runtimeType', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'runtimeSessionId', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'lastConsumedEventId', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
    { name: 'sessionCreatedAt', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
  ]
  const sql = normalizedSql(
    sqlite
      .prepare<{ sql: string | null }, []>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='sessionCheckpoints'",
      )
      .get()?.sql ?? null,
  )
  const hasCursorCheck =
    /check\s*\(\s*(?:sessioncheckpoints\.)?lastconsumedeventid\s*>=\s*0\s*\)/.test(sql)
  const identityIndex = objects.find(
    (object) =>
      object.type === 'index' && object.name === 'sessionCheckpointsRuntimeIdentityUnique',
  )
  const hasIdentityIndex =
    identityIndex !== undefined &&
    normalizedSql(identityIndex.sql) === normalizedSql(CHECKPOINT_INDEX_DDL)
  if (
    columns.length !== expected.length ||
    columns.some((column, index) => {
      const wanted = expected[index]
      return (
        !wanted ||
        column.name !== wanted.name ||
        column.type.toUpperCase() !== wanted.type ||
        column.notnull !== wanted.notnull ||
        column.dflt_value !== wanted.dflt_value ||
        column.pk !== wanted.pk
      )
    }) ||
    !hasCursorCheck ||
    !hasIdentityIndex
  )
    throw new Error(
      `Invalid sessionCheckpoints definition: ${JSON.stringify({ objects, columns, sql })}`,
    )
}

/**
 * 接入器本机库初始化的迁移入口。
 *
 * 保留原有的 fail-closed 意图：未知表/索引/触发器一律拒绝接管；只允许本库自己的对象。
 * 迁移是有序、事务化、只前进的：已应用哈希必须是已知列表的前缀，比程序新就拒绝启动，
 * 缺哪一步就补哪一步（历史库靠 baseline 哈希被认成 v1，只补 v2）。
 */
function initializeDatabase(sqlite: Database): DrizzleDb {
  sqlite.transaction(() => {
    const objects = userObjects(sqlite)
    const unknown = objects.filter((object) => {
      if (object.type === 'index' && ALLOWED_INDEXES.has(object.name)) return false
      return object.type !== 'table' || !ALLOWED_TABLES.has(object.name)
    })
    if (unknown.length > 0)
      throw new Error(
        `Unknown Daemon database objects: ${JSON.stringify({ unknown, inventory: objects })}`,
      )

    assertMigrationMetadata(sqlite, objects)
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
    `)

    const applied = sqlite
      .prepare<{ hash: string }, []>('SELECT hash FROM __drizzle_migrations ORDER BY id')
      .all()
      .map((row) => row.hash)
    if (applied.length > MIGRATIONS.length)
      throw new Error(
        `Daemon database is newer than this build: applied ${applied.length} migrations, known ${MIGRATIONS.length}`,
      )
    for (const [index, hash] of applied.entries()) {
      if (hash !== MIGRATIONS[index].hash)
        throw new Error(`Unknown Daemon database migration at index ${index}: ${hash}`)
    }
    // 表已存在但没有迁移记录（基线之前的历史库）：从 v1 开始补，v1 的 DDL 是 IF NOT EXISTS，
    // 幂等；这样 v1 的哈希也会落库，下次启动的前缀校验才对得上。
    const start = applied.length
    const insert = sqlite.prepare(
      'INSERT INTO __drizzle_migrations (hash, createdAt) VALUES (?, ?)',
    )
    for (const migration of MIGRATIONS.slice(start)) {
      migration.apply(sqlite)
      insert.run(migration.hash, Date.now())
    }

    assertCheckpointDefinition(sqlite, userObjects(sqlite))
  })()
  return drizzle({ client: sqlite, schema })
}

function isConnectionHealthy(sqlite: Database): boolean {
  try {
    sqlite.prepare('SELECT 1').get()
    return true
  } catch {
    return false
  }
}

export function getDatabase(): DrizzleDb {
  if (db) {
    const now = Date.now()
    if (now - lastHealthCheck > HEALTH_CHECK_INTERVAL) {
      lastHealthCheck = now
      if (!isConnectionHealthy(db.$client)) {
        db.$client.close()
        db = null
      }
    }
    if (db) return db
  }
  const sqlite = createConnection()
  try {
    db = initializeDatabase(sqlite)
    lastHealthCheck = Date.now()
    return db
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export function closeDatabase(): void {
  if (!db) return
  db.$client.close()
  db = null
}
