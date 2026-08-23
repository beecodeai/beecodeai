import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const originalDbPath = process.env.BEECODEAI_DB_PATH
const originalEnv = process.env.BEECODEAI_ENV
let dir: string
let database: typeof import('../../src/db/database.js')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ownership-schema-'))
  process.env.BEECODEAI_ENV = 'test'
  process.env.BEECODEAI_DB_PATH = join(dir, 'daemon.db')
  vi.resetModules()
  database = await import('../../src/db/database.js')
})

afterEach(async () => {
  database.closeDatabase()
  if (originalDbPath === undefined) delete process.env.BEECODEAI_DB_PATH
  else process.env.BEECODEAI_DB_PATH = originalDbPath
  if (originalEnv === undefined) delete process.env.BEECODEAI_ENV
  else process.env.BEECODEAI_ENV = originalEnv
  await rm(dir, { recursive: true, force: true })
})

function createFixture(setup: (sqlite: Database) => void): void {
  const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
  setup(sqlite)
  sqlite.close()
}

function inspectFixture(): {
  objects: Array<{ type: string; name: string; sql: string | null }>
  checkpoints: unknown[]
  migrations: unknown[]
} {
  const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
  try {
    const hasTable = (name: string): boolean =>
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) != null
    return {
      objects: sqlite
        .prepare(
          "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .all() as Array<{ type: string; name: string; sql: string | null }>,
      checkpoints: hasTable('sessionCheckpoints')
        ? sqlite.prepare('SELECT * FROM sessionCheckpoints ORDER BY sessionId').all()
        : [],
      migrations: hasTable('__drizzle_migrations')
        ? sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all()
        : [],
    }
  } finally {
    sqlite.close()
  }
}

const BPR6_SHA = '4179d3f6eec6f27f40becfee7fdb7c48d0e43c59'
const frozenFiles = new Map<string, string>()

function frozenFile(path: string): string {
  const cached = frozenFiles.get(path)
  if (cached !== undefined) return cached
  const content = execFileSync('git', ['show', `${BPR6_SHA}:${path}`], {
    cwd: join(import.meta.dirname, '../../..'),
    encoding: 'utf8',
  })
  frozenFiles.set(path, content)
  return content
}

function applyFrozenBpr6Migrations(sqlite: Database): void {
  const journal = JSON.parse(frozenFile('daemon/drizzle/meta/_journal.json')) as {
    entries: Array<{ tag: string }>
  }
  sqlite.transaction(() => {
    for (const entry of journal.entries) {
      const sql = frozenFile(`daemon/drizzle/${entry.tag}.sql`)
      for (const statement of sql.split('--> statement-breakpoint')) {
        if (statement.trim()) sqlite.exec(statement)
      }
    }
  })()
}

describe('daemon ownership database allowlist', () => {
  it('creates only migration metadata, the checkpoint table, and its identity index', () => {
    const sqlite = database.getDatabase().$client
    const objects = sqlite
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all()
    expect(objects).toEqual([
      { type: 'index', name: 'sessionCheckpointsRuntimeIdentityUnique' },
      { type: 'table', name: '__drizzle_migrations' },
      { type: 'table', name: 'sessionCheckpoints' },
    ])
    expect(sqlite.prepare('PRAGMA table_info(sessionCheckpoints)').all()).toEqual([
      expect.objectContaining({ name: 'sessionId', type: 'INTEGER', notnull: 1, pk: 1 }),
      expect.objectContaining({ name: 'taskId', type: 'INTEGER', notnull: 0, pk: 0 }),
      expect.objectContaining({ name: 'agentId', type: 'INTEGER', notnull: 0, pk: 0 }),
      expect.objectContaining({ name: 'runtimeType', type: 'TEXT', notnull: 0, pk: 0 }),
      expect.objectContaining({ name: 'runtimeSessionId', type: 'TEXT', notnull: 0, pk: 0 }),
      expect.objectContaining({
        name: 'lastConsumedEventId',
        type: 'INTEGER',
        notnull: 1,
        pk: 0,
        dflt_value: '0',
      }),
    ])
  })

  it('atomically rejects a non-empty exact BPR 6 legacy schema without changing metadata', () => {
    createFixture((sqlite) => {
      applyFrozenBpr6Migrations(sqlite)
      sqlite
        .prepare(
          'INSERT INTO sessions(id, task_id, agent_id, workdir, created_at, last_consumed_event_id, runtime_type) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('session-product-row', 'task-1', 'agent-1', '/tmp/workdir', 1, 0, 'claude')
    })
    const before = inspectFixture()

    expect(() => database.getDatabase()).toThrow(/Legacy center tables contain data.*sessions/)
    expect(inspectFixture()).toEqual(before)
  })

  it.each([
    ['table', 'CREATE TABLE surprise (id TEXT)'],
    ['view', 'CREATE VIEW surprise AS SELECT 1 AS value'],
    [
      'trigger',
      'CREATE TABLE holder (id TEXT); CREATE TRIGGER surprise AFTER INSERT ON holder BEGIN DELETE FROM holder; END',
    ],
  ])('atomically rejects an unknown %s and reports the complete object inventory', (_kind, ddl) => {
    createFixture((sqlite) => sqlite.exec(ddl))
    const before = inspectFixture()

    expect(() => database.getDatabase()).toThrow(/Unknown Daemon database objects:.*surprise/)
    expect(inspectFixture()).toEqual(before)
  })

  it.each([
    [
      'missing primary key',
      'CREATE TABLE sessionCheckpoints (sessionId TEXT NOT NULL, taskId INTEGER, agentId INTEGER, runtimeType TEXT, runtimeSessionId TEXT, lastConsumedEventId INTEGER DEFAULT 0 NOT NULL CHECK(lastConsumedEventId >= 0)); CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique ON sessionCheckpoints(runtimeType, runtimeSessionId) WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL',
    ],
    [
      'non-null runtime id',
      'CREATE TABLE sessionCheckpoints (sessionId TEXT PRIMARY KEY NOT NULL, taskId INTEGER, agentId INTEGER, runtimeType TEXT, runtimeSessionId TEXT NOT NULL, lastConsumedEventId INTEGER DEFAULT 0 NOT NULL CHECK(lastConsumedEventId >= 0)); CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique ON sessionCheckpoints(runtimeType, runtimeSessionId) WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL',
    ],
    [
      'missing cursor default',
      'CREATE TABLE sessionCheckpoints (sessionId TEXT PRIMARY KEY NOT NULL, taskId INTEGER, agentId INTEGER, runtimeType TEXT, runtimeSessionId TEXT, lastConsumedEventId INTEGER NOT NULL CHECK(lastConsumedEventId >= 0)); CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique ON sessionCheckpoints(runtimeType, runtimeSessionId) WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL',
    ],
    [
      'missing non-negative check',
      'CREATE TABLE sessionCheckpoints (sessionId TEXT PRIMARY KEY NOT NULL, taskId INTEGER, agentId INTEGER, runtimeType TEXT, runtimeSessionId TEXT, lastConsumedEventId INTEGER DEFAULT 0 NOT NULL); CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique ON sessionCheckpoints(runtimeType, runtimeSessionId) WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL',
    ],
    [
      'extra index',
      'CREATE TABLE sessionCheckpoints (sessionId TEXT PRIMARY KEY NOT NULL, taskId INTEGER, agentId INTEGER, runtimeType TEXT, runtimeSessionId TEXT, lastConsumedEventId INTEGER DEFAULT 0 NOT NULL CHECK(lastConsumedEventId >= 0)); CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique ON sessionCheckpoints(runtimeType, runtimeSessionId) WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL; CREATE INDEX checkpoint_runtime_projection ON sessionCheckpoints(runtimeSessionId)',
    ],
    [
      'missing Runtime identity index',
      'CREATE TABLE sessionCheckpoints (sessionId TEXT PRIMARY KEY NOT NULL, taskId INTEGER, agentId INTEGER, runtimeType TEXT, runtimeSessionId TEXT, lastConsumedEventId INTEGER DEFAULT 0 NOT NULL CHECK(lastConsumedEventId >= 0))',
    ],
  ])('atomically rejects checkpoint DDL with %s', (_case, ddl) => {
    createFixture((sqlite) => {
      sqlite.exec(
        `CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, createdAt INTEGER NOT NULL); INSERT INTO __drizzle_migrations(hash, createdAt) VALUES ('old', 99); ${ddl}`,
      )
    })
    const before = inspectFixture()

    expect(() => database.getDatabase()).toThrow(
      /Invalid sessionCheckpoints|Unknown Daemon database objects/,
    )
    expect(inspectFixture()).toEqual(before)
  })

  it('rejects empty center table names with non-BPR-6 definitions', () => {
    createFixture((sqlite) => {
      sqlite.exec('CREATE TABLE sessions (opaque TEXT); CREATE TABLE agents (also_opaque INTEGER)')
    })
    const before = inspectFixture()

    expect(() => database.getDatabase()).toThrow(/Legacy center schema does not match BPR 6/)
    expect(inspectFixture()).toEqual(before)
  })

  it('resets only the complete empty BPR 6 migration result to the fresh schema', () => {
    createFixture((sqlite) => applyFrozenBpr6Migrations(sqlite))

    database.getDatabase()

    expect(inspectFixture()).toMatchObject({
      objects: [
        expect.objectContaining({
          type: 'index',
          name: 'sessionCheckpointsRuntimeIdentityUnique',
        }),
        expect.objectContaining({ type: 'table', name: '__drizzle_migrations' }),
        expect.objectContaining({ type: 'table', name: 'sessionCheckpoints' }),
      ],
      checkpoints: [],
    })
  })

  it('atomically rejects a legacy checkpoint row instead of migrating it', () => {
    createFixture((sqlite) => {
      applyFrozenBpr6Migrations(sqlite)
      sqlite
        .prepare(
          'INSERT INTO session_checkpoints(session_id, runtime_session_id, last_consumed_event_id) VALUES (?, ?, ?)',
        )
        .run('session-1', 'runtime-1', 7)
    })
    const before = inspectFixture()

    expect(() => database.getDatabase()).toThrow(
      /Legacy center tables contain data.*session_checkpoints/,
    )
    expect(inspectFixture()).toEqual(before)
  })
})
