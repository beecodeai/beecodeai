import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const originalDbPath = process.env.BEECODEAI_DB_PATH
const originalEnv = process.env.BEECODEAI_ENV
let dir: string

const V1_DDL = `CREATE TABLE sessionCheckpoints (
  sessionId INTEGER PRIMARY KEY NOT NULL,
  taskId INTEGER,
  agentId INTEGER,
  runtimeType TEXT,
  runtimeSessionId TEXT,
  lastConsumedEventId INTEGER DEFAULT 0 NOT NULL,
  CONSTRAINT sessionCheckpointsCursorNonNegative CHECK (lastConsumedEventId >= 0)
)`
const INDEX_DDL = `CREATE UNIQUE INDEX sessionCheckpointsRuntimeIdentityUnique
  ON sessionCheckpoints (runtimeType, runtimeSessionId)
  WHERE runtimeType IS NOT NULL AND runtimeSessionId IS NOT NULL`
const BASELINE_HASH = createHash('sha256').update(`${V1_DDL};${INDEX_DDL}`).digest('hex')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'daemon-migration-'))
  process.env.BEECODEAI_ENV = 'test'
  process.env.BEECODEAI_DB_PATH = join(dir, 'daemon.db')
  vi.resetModules()
})

afterEach(async () => {
  const database = await import('../../src/db/database.js')
  database.closeDatabase()
  if (originalDbPath === undefined) delete process.env.BEECODEAI_DB_PATH
  else process.env.BEECODEAI_DB_PATH = originalDbPath
  if (originalEnv === undefined) delete process.env.BEECODEAI_ENV
  else process.env.BEECODEAI_ENV = originalEnv
  await rm(dir, { recursive: true, force: true })
})

function columns(): string[] {
  const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
  try {
    return (
      sqlite.prepare('PRAGMA table_info(sessionCheckpoints)').all() as Array<{ name: string }>
    ).map((column) => column.name)
  } finally {
    sqlite.close()
  }
}

function appliedHashes(): string[] {
  const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
  try {
    return (
      sqlite.prepare('SELECT hash FROM __drizzle_migrations ORDER BY id').all() as Array<{
        hash: string
      }>
    ).map((row) => row.hash)
  } finally {
    sqlite.close()
  }
}

describe('daemon database migrations', () => {
  it('creates the current schema on a fresh database', async () => {
    const database = await import('../../src/db/database.js')
    database.getDatabase()
    expect(columns()).toEqual([
      'sessionId',
      'taskId',
      'agentId',
      'runtimeType',
      'runtimeSessionId',
      'lastConsumedEventId',
      'sessionCreatedAt',
    ])
    expect(appliedHashes()).toHaveLength(2)
  })

  it('upgrades an existing v1 database without losing rows', async () => {
    const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
    sqlite.exec(`
      CREATE TABLE __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      ${V1_DDL};
      ${INDEX_DDL};
    `)
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, createdAt) VALUES (?, ?)')
      .run(BASELINE_HASH, 1)
    sqlite
      .prepare(
        'INSERT INTO sessionCheckpoints (sessionId, taskId, agentId, lastConsumedEventId) VALUES (1, 2, 3, 9)',
      )
      .run()
    sqlite.close()

    const database = await import('../../src/db/database.js')
    database.getDatabase()
    expect(columns()).toContain('sessionCreatedAt')
    const checkpoints = await import('../../src/db/session-checkpoints.js')
    expect(checkpoints.getSessionCheckpoint(database.getDatabase(), 1)).toMatchObject({
      taskId: 2,
      agentId: 3,
      lastConsumedEventId: 9,
      sessionCreatedAt: null,
    })
  })

  it('adopts a database that has the table but no migration rows, twice', async () => {
    const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
    sqlite.exec(`
      ${V1_DDL};
      ${INDEX_DDL};
    `)
    sqlite
      .prepare('INSERT INTO sessionCheckpoints (sessionId, lastConsumedEventId) VALUES (5, 7)')
      .run()
    sqlite.close()

    const first = await import('../../src/db/database.js')
    expect(() => first.getDatabase()).not.toThrow()
    expect(appliedHashes()).toHaveLength(2)
    first.closeDatabase()

    // 第二次启动同样要能过：前缀校验必须对得上。
    vi.resetModules()
    const second = await import('../../src/db/database.js')
    expect(() => second.getDatabase()).not.toThrow()
    expect(columns()).toContain('sessionCreatedAt')
  })

  it('refuses a database written by a newer build', async () => {
    const sqlite = new Database(process.env.BEECODEAI_DB_PATH as string)
    sqlite.exec(`
      CREATE TABLE __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      ${V1_DDL};
      ${INDEX_DDL};
    `)
    const insert = sqlite.prepare(
      'INSERT INTO __drizzle_migrations (hash, createdAt) VALUES (?, ?)',
    )
    insert.run(BASELINE_HASH, 1)
    insert.run('future-migration-hash', 2)
    insert.run('even-newer-hash', 3)
    sqlite.close()

    const database = await import('../../src/db/database.js')
    expect(() => database.getDatabase()).toThrow(/newer than this build/)
  })
})
