import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const originalDbPath = process.env.BEECODEAI_DB_PATH
const originalEnv = process.env.BEECODEAI_ENV
let dir: string
let dbPath: string
let database: typeof import('../../src/db/database.js')
let checkpoints: typeof import('../../src/db/session-checkpoints.js')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'session-checkpoints-'))
  dbPath = join(dir, 'daemon.db')
  process.env.BEECODEAI_ENV = 'test'
  process.env.BEECODEAI_DB_PATH = dbPath
  vi.resetModules()
  database = await import('../../src/db/database.js')
  checkpoints = await import('../../src/db/session-checkpoints.js')
})

afterEach(async () => {
  database.closeDatabase()
  if (originalDbPath === undefined) delete process.env.BEECODEAI_DB_PATH
  else process.env.BEECODEAI_DB_PATH = originalDbPath
  if (originalEnv === undefined) delete process.env.BEECODEAI_ENV
  else process.env.BEECODEAI_ENV = originalEnv
  await rm(dir, { recursive: true, force: true })
})

describe('session checkpoint repository', () => {
  it('creates only the canonical three-column checkpoint table', () => {
    const db = database.getDatabase()
    const sqlite = db.$client as unknown as Database.Database
    const columns = sqlite.prepare('PRAGMA table_info(session_checkpoints)').all()
    expect(columns).toEqual([
      expect.objectContaining({ name: 'session_id', type: 'TEXT', notnull: 1, pk: 1 }),
      expect.objectContaining({ name: 'runtime_session_id', type: 'TEXT', notnull: 0, pk: 0 }),
      expect.objectContaining({
        name: 'last_consumed_event_id',
        type: 'INTEGER',
        notnull: 1,
        pk: 0,
        dflt_value: '0',
      }),
    ])
    expect(() =>
      sqlite
        .prepare(
          'INSERT INTO session_checkpoints (session_id, last_consumed_event_id) VALUES (?, ?)',
        )
        .run('negative', -1),
    ).toThrow()
  })

  it('persists runtime hints across a real SQLite restart without autonomous recovery data', () => {
    const db = database.getDatabase()
    expect(checkpoints.getOrCreateSessionCheckpoint(db, 's1')).toEqual({
      session_id: 's1',
      runtime_session_id: null,
      last_consumed_event_id: 0,
    })
    checkpoints.setRuntimeSessionId(db, 's1', 'runtime-1')
    checkpoints.advanceConsumedEventId(db, 's1', 12)
    database.closeDatabase()

    vi.resetModules()
    return import('../../src/db/database.js').then(async (reopenedDatabase) => {
      const reopenedCheckpoints = await import('../../src/db/session-checkpoints.js')
      expect(
        reopenedCheckpoints.getSessionCheckpoint(reopenedDatabase.getDatabase(), 's1'),
      ).toEqual({
        session_id: 's1',
        runtime_session_id: 'runtime-1',
        last_consumed_event_id: 12,
      })
      reopenedDatabase.closeDatabase()
    })
  })

  it('advances the cursor monotonically and atomically resets hint and cursor for fresh execution', () => {
    const db = database.getDatabase()
    checkpoints.getOrCreateSessionCheckpoint(db, 's1')
    checkpoints.setRuntimeSessionId(db, 's1', 'runtime-1')
    checkpoints.advanceConsumedEventId(db, 's1', 12)
    checkpoints.advanceConsumedEventId(db, 's1', 5)
    expect(checkpoints.getSessionCheckpoint(db, 's1')).toMatchObject({
      runtime_session_id: 'runtime-1',
      last_consumed_event_id: 12,
    })
    expect(checkpoints.resetSessionCheckpointForFreshExecution(db, 's1')).toEqual({
      session_id: 's1',
      runtime_session_id: null,
      last_consumed_event_id: 0,
    })
  })
})
