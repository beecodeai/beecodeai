import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { getBeecodeaiDir, getEnv, getEnvSuffix, isDevEnv, isProductionPath } from '../env-config'
import { LEGACY_SCHEMA_SHA256 } from './legacy-schema-manifest'
import * as schema from './schema'

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

const CHECKPOINT_DDL = `CREATE TABLE sessionCheckpoints (
  sessionId TEXT PRIMARY KEY NOT NULL,
  runtimeSessionId TEXT,
  lastConsumedEventId INTEGER DEFAULT 0 NOT NULL,
  CONSTRAINT sessionCheckpointsCursorNonNegative CHECK (lastConsumedEventId >= 0)
)`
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
const LEGACY_CHECKPOINT_TABLE = 'session_checkpoints'
const ALLOWED_TABLES = new Set([
  '__drizzle_migrations',
  LEGACY_CHECKPOINT_TABLE,
  'sessionCheckpoints',
])
const BASELINE_HASH = createHash('sha256').update(CHECKPOINT_DDL).digest('hex')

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

function createConnection(): Database.Database {
  const { dataDir, dbPath } = resolveDbPath()
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })
  const sqlite = new Database(dbPath)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('synchronous = NORMAL')
  sqlite.pragma('wal_autocheckpoint = 1000')
  return sqlite
}

function userObjects(
  sqlite: Database.Database,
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

function tableColumns(sqlite: Database.Database, table: string): TableColumn[] {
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
      .filter((object) => LEGACY_TABLES.includes(object.tbl_name as never))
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

function assertMigrationMetadata(
  sqlite: Database.Database,
  objects: ReturnType<typeof userObjects>,
  hasLegacy: boolean,
): void {
  if (!objects.some((object) => object.type === 'table' && object.name === '__drizzle_migrations'))
    return
  const columns = tableColumns(sqlite, '__drizzle_migrations')
  const expected = [
    { name: 'id', type: 'INTEGER', notnull: 0, pk: 1 },
    { name: 'hash', type: 'TEXT', notnull: 1, pk: 0 },
    { name: hasLegacy ? 'created_at' : 'createdAt', type: 'INTEGER', notnull: 1, pk: 0 },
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
  sqlite: Database.Database,
  objects: ReturnType<typeof userObjects>,
): void {
  const legacyTable = objects.find(
    (object) => object.type === 'table' && object.name === LEGACY_CHECKPOINT_TABLE,
  )
  const tableName = legacyTable ? LEGACY_CHECKPOINT_TABLE : 'sessionCheckpoints'
  const table = objects.find((object) => object.type === 'table' && object.name === tableName)
  if (!table) return
  const columns = tableColumns(sqlite, tableName)
  const expected = legacyTable
    ? [
        { name: 'session_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'runtime_session_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
        { name: 'last_consumed_event_id', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
      ]
    : [
        { name: 'sessionId', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'runtimeSessionId', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
        { name: 'lastConsumedEventId', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
      ]
  const sql = normalizedSql(
    sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
      .pluck()
      .get(tableName) as string | null,
  )
  const hasCursorCheck = legacyTable
    ? /check\s*\(\s*(?:session_checkpoints\.)?last_consumed_event_id\s*>=\s*0\s*\)/.test(sql)
    : /check\s*\(\s*(?:sessioncheckpoints\.)?lastconsumedeventid\s*>=\s*0\s*\)/.test(sql)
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
    !hasCursorCheck
  )
    throw new Error(`Invalid ${tableName} definition: ${JSON.stringify({ objects, columns, sql })}`)
}

/** One fail-closed ownership cutover; no center product fact is migrated or inferred. */
function initializeDatabase(sqlite: Database.Database): DrizzleDb {
  sqlite.transaction(() => {
    const objects = userObjects(sqlite)
    const unknown = objects.filter((object) => {
      if (object.type === 'index' && LEGACY_TABLES.includes(object.tbl_name as never)) return false
      return (
        object.type !== 'table' ||
        (!ALLOWED_TABLES.has(object.name) && !LEGACY_TABLES.includes(object.name as never))
      )
    })
    if (unknown.length > 0)
      throw new Error(
        `Unknown Daemon database objects: ${JSON.stringify({ unknown, inventory: objects })}`,
      )

    const hasLegacy = objects.some((object) => LEGACY_TABLES.includes(object.tbl_name as never))
    assertMigrationMetadata(sqlite, objects, hasLegacy)
    assertCheckpointDefinition(sqlite, objects)
    assertLegacySchema(objects)

    const nonEmpty = LEGACY_TABLES.filter((table) => {
      if (!objects.some((object) => object.type === 'table' && object.name === table)) return false
      return sqlite.prepare(`SELECT EXISTS(SELECT 1 FROM "${table}" LIMIT 1)`).pluck().get() === 1
    })
    if (nonEmpty.length > 0)
      throw new Error(
        `Legacy center tables contain data: ${JSON.stringify({ nonEmpty, inventory: objects })}`,
      )

    const legacyCheckpoints = objects.some((object) => object.name === LEGACY_CHECKPOINT_TABLE)
      ? (sqlite
          .prepare(
            'SELECT session_id AS sessionId, runtime_session_id AS runtimeSessionId, last_consumed_event_id AS lastConsumedEventId FROM session_checkpoints',
          )
          .all() as Array<{
          sessionId: string
          runtimeSessionId: string | null
          lastConsumedEventId: number
        }>)
      : []
    for (const table of LEGACY_TABLES) sqlite.exec(`DROP TABLE IF EXISTS "${table}"`)
    sqlite.exec(`DROP TABLE IF EXISTS "${LEGACY_CHECKPOINT_TABLE}"`)
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      ${CHECKPOINT_DDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')};
      DELETE FROM __drizzle_migrations;
    `)
    const insertCheckpoint = sqlite.prepare(
      'INSERT INTO sessionCheckpoints(sessionId,runtimeSessionId,lastConsumedEventId) VALUES(?,?,?)',
    )
    for (const checkpoint of legacyCheckpoints)
      insertCheckpoint.run(
        checkpoint.sessionId,
        checkpoint.runtimeSessionId,
        checkpoint.lastConsumedEventId,
      )
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, createdAt) VALUES (?, ?)')
      .run(BASELINE_HASH, 1)
  })()
  return drizzle({ client: sqlite, schema })
}

function isConnectionHealthy(sqlite: Database.Database): boolean {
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
