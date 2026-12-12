import type { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  it('creates the canonical attribution columns and unique Runtime identity index', () => {
    const db = database.getDatabase()
    const sqlite = db.$client as unknown as Database
    const columns = sqlite.prepare('PRAGMA table_info(sessionCheckpoints)').all()
    expect(columns).toEqual([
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
      expect.objectContaining({
        name: 'sessionCreatedAt',
        type: 'INTEGER',
        notnull: 0,
        pk: 0,
        dflt_value: null,
      }),
    ])
    expect(() =>
      sqlite
        .prepare('INSERT INTO sessionCheckpoints (sessionId, lastConsumedEventId) VALUES (?, ?)')
        .run(1, -1),
    ).toThrow()
    expect(
      sqlite
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='index' AND name='sessionCheckpointsRuntimeIdentityUnique'",
        )
        .get(),
    ).toMatchObject({
      sql: expect.stringMatching(
        /UNIQUE INDEX[\s\S]*runtimeType[\s\S]*runtimeSessionId[\s\S]*WHERE[\s\S]*runtimeType[\s\S]*IS NOT NULL[\s\S]*runtimeSessionId[\s\S]*IS NOT NULL/i,
      ),
    })
  })

  it('atomically binds immutable attribution and persists it across a real SQLite restart', () => {
    const db = database.getDatabase()
    expect(checkpoints.getOrCreateSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      taskId: null,
      agentId: null,
      runtimeType: null,
      runtimeSessionId: null,
      lastConsumedEventId: 0,
      sessionCreatedAt: null,
    })
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    database.closeDatabase()

    vi.resetModules()
    return import('../../src/db/database.js').then(async (reopenedDatabase) => {
      const reopenedCheckpoints = await import('../../src/db/session-checkpoints.js')
      expect(
        reopenedCheckpoints.getSessionCheckpoint(reopenedDatabase.getDatabase(), 335153),
      ).toEqual({
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-1',
        lastConsumedEventId: 12,
        sessionCreatedAt: null,
      })
      reopenedDatabase.closeDatabase()
    })
  })

  it('accepts an identical binding idempotently and rejects every attempted rebind', () => {
    const db = database.getDatabase()
    checkpoints.getOrCreateSessionCheckpoint(db, 335153)
    const binding = {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    } as const
    expect(checkpoints.bindSessionCheckpoint(db, binding)).toMatchObject(binding)
    expect(checkpoints.bindSessionCheckpoint(db, binding)).toMatchObject(binding)

    for (const different of [
      { ...binding, taskId: 1014 },
      { ...binding, agentId: 603397 },
      { ...binding, runtimeType: 'codex' as const },
      { ...binding, runtimeSessionId: 'runtime-2' },
    ]) {
      expect(() => checkpoints.bindSessionCheckpoint(db, different)).toThrow(
        /checkpoint binding conflict/i,
      )
    }
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toMatchObject(binding)
  })

  it('rejects assigning one Runtime identity tuple to two Sessions', () => {
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })

    expect(() =>
      checkpoints.bindSessionCheckpoint(db, {
        sessionId: 335154,
        taskId: 1014,
        agentId: 603397,
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-1',
      }),
    ).toThrow(/Runtime identity is already bound/i)
    expect(checkpoints.getSessionCheckpoint(db, 335154)).toBeUndefined()
  })

  it('validates immutable ownership before a bound Session starts another Worker', () => {
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })

    expect(
      checkpoints.assertSessionCheckpointOwnership(db, {
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        runtimeType: 'claude',
      }),
    ).toBe('runtime-1')
    for (const different of [
      { sessionId: 335153, taskId: 1014, agentId: 603396, runtimeType: 'claude' },
      { sessionId: 335153, taskId: 1013, agentId: 603397, runtimeType: 'claude' },
      { sessionId: 335153, taskId: 1013, agentId: 603396, runtimeType: 'codex' },
    ]) {
      expect(() => checkpoints.assertSessionCheckpointOwnership(db, different)).toThrow(
        /checkpoint ownership conflict/i,
      )
    }
  })

  it('fails closed on a partially populated checkpoint before Worker creation', () => {
    const db = database.getDatabase()
    checkpoints.getOrCreateSessionCheckpoint(db, 335153)
    db.$client
      .prepare('UPDATE sessionCheckpoints SET taskId = ? WHERE sessionId = ?')
      .run(1013, 335153)

    expect(() =>
      checkpoints.assertSessionCheckpointOwnership(db, {
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        runtimeType: 'claude',
      }),
    ).toThrow(/checkpoint ownership conflict/i)
  })

  it('advances the cursor monotonically without changing an immutable binding', () => {
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    checkpoints.advanceConsumedEventId(db, 335153, 5)
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      sessionCreatedAt: null,
    })
  })
})
