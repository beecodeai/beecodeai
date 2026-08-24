import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { getBeecodeaiDir, getEnv, getEnvSuffix, isDevEnv, isProductionPath } from '../env-config'
import { LEGACY_SCHEMA_SHA256 } from './legacy-schema-manifest'
import * as schema from './schema'

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

const CHECKPOINT_DDL = `CREATE TABLE sessionCheckpoints (
  sessionId INTEGER PRIMARY KEY NOT NULL,
  taskId INTEGER,
  agentId INTEGER,
  runtimeType TEXT,
  runtimeSessionId TEXT,
  lastConsumedEventId INTEGER DEFAULT 0 NOT NULL,
  CONSTRAINT sessionCheckpointsCursorNonNegative CHECK (lastConsumedEventId >= 0)
)`
const CHECKPOINT_INDEX_DDL = `CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique
  ON sessionCheckpoints (runtimeType, runtimeSessionId)
  WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL`
const LEGACY_TABLES = [
  'agent_memories',
  'agents',
  'collections',
  'credential_files',
  'credentials',
  'model_providers',
  'pull_requests',
  'repos',
  'sessions',
  'stages',
  'task_events',
  'tasks',
] as const
const LEGACY_SCHEMA_TABLES = [...LEGACY_TABLES, 'session_checkpoints'] as const
const ALLOWED_TABLES = new Set(['__drizzle_migrations', 'sessionCheckpoints'])
const ALLOWED_INDEXES = new Set(['sessionCheckpointsRuntimeIdentityUnique'])
const BASELINE_HASH = createHash('sha256')
  .update(`${CHECKPOINT_DDL};${CHECKPOINT_INDEX_DDL}`)
  .digest('hex')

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

function objectFingerprint(object: { type: string; name: string; sql?: string | null }): string {
  return createHash('sha256')
    .update(normalizedSql(object.sql ?? null))
    .digest('hex')
}

function assertLegacySchema(objects: ReturnType<typeof userObjects>): void {
  const actualLegacy = new Map(
    objects
      .filter((object) => LEGACY_SCHEMA_TABLES.includes(object.tbl_name as never))
      .map((object) => [`${object.type}:${object.name}`, objectFingerprint(object)]),
  )
  const hasLegacy = actualLegacy.size > 0
  if (!hasLegacy) return
  const mismatches = [...new Set([...LEGACY_SCHEMA_SHA256.keys(), ...actualLegacy.keys()])]
    .sort()
    .filter((key) => actualLegacy.get(key) !== LEGACY_SCHEMA_SHA256.get(key))
    .map((key) => ({
      object: key,
      expected_sha256: LEGACY_SCHEMA_SHA256.get(key) ?? null,
      actual_sha256: actualLegacy.get(key) ?? null,
    }))
  if (mismatches.length > 0)
    throw new Error(
      `Legacy center schema does not match BPR 6: ${JSON.stringify({ mismatches, inventory: objects })}`,
    )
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
  const expected = [
    { name: 'sessionId', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 },
    { name: 'taskId', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'agentId', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'runtimeType', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'runtimeSessionId', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'lastConsumedEventId', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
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

/** One fail-closed ownership cutover; no center product fact is migrated or inferred. */
function initializeDatabase(sqlite: Database): DrizzleDb {
  sqlite.transaction(() => {
    const objects = userObjects(sqlite)
    const unknown = objects.filter((object) => {
      if (object.type === 'index' && LEGACY_SCHEMA_TABLES.includes(object.tbl_name as never))
        return false
      if (object.type === 'index' && ALLOWED_INDEXES.has(object.name)) return false
      return (
        object.type !== 'table' ||
        (!ALLOWED_TABLES.has(object.name) && !LEGACY_SCHEMA_TABLES.includes(object.name as never))
      )
    })
    if (unknown.length > 0)
      throw new Error(
        `Unknown Daemon database objects: ${JSON.stringify({ unknown, inventory: objects })}`,
      )

    assertMigrationMetadata(sqlite, objects)
    assertCheckpointDefinition(sqlite, objects)
    assertLegacySchema(objects)

    const nonEmpty = LEGACY_SCHEMA_TABLES.filter((table) => {
      if (!objects.some((object) => object.type === 'table' && object.name === table)) return false
      return (
        sqlite
          .prepare<{ present: number }, []>(
            `SELECT EXISTS(SELECT 1 FROM "${table}" LIMIT 1) AS present`,
          )
          .get()?.present === 1
      )
    })
    if (nonEmpty.length > 0)
      throw new Error(
        `Legacy center tables contain data: ${JSON.stringify({ nonEmpty, inventory: objects })}`,
      )

    for (const table of LEGACY_SCHEMA_TABLES) sqlite.exec(`DROP TABLE IF EXISTS "${table}"`)
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      ${CHECKPOINT_DDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')};
      ${CHECKPOINT_INDEX_DDL.replace('CREATE UNIQUE INDEX ', 'CREATE UNIQUE INDEX IF NOT EXISTS ')};
      DELETE FROM __drizzle_migrations;
    `)
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, createdAt) VALUES (?, ?)')
      .run(BASELINE_HASH, 1)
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
