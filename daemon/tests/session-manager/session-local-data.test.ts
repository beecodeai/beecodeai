import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const originalDbPath = process.env.BEECODEAI_DB_PATH
const originalEnv = process.env.BEECODEAI_ENV
const originalDir = process.env.BEECODEAI_DIR
let dir: string
let database: typeof import('../../src/db/database.js')
let checkpoints: typeof import('../../src/db/session-checkpoints.js')
let localData: typeof import('../../src/session-manager/session-local-data.js')
let resume: typeof import('../../src/session-manager/session-resume.js')
let paths: typeof import('../../src/services/task-paths.js')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'session-local-data-'))
  process.env.BEECODEAI_ENV = 'test'
  process.env.BEECODEAI_DB_PATH = join(dir, 'daemon.db')
  process.env.BEECODEAI_DIR = join(dir, 'data')
  vi.resetModules()
  database = await import('../../src/db/database.js')
  checkpoints = await import('../../src/db/session-checkpoints.js')
  localData = await import('../../src/session-manager/session-local-data.js')
  resume = await import('../../src/session-manager/session-resume.js')
  paths = await import('../../src/services/task-paths.js')
})

afterEach(async () => {
  database.closeDatabase()
  for (const [key, value] of [
    ['BEECODEAI_DB_PATH', originalDbPath],
    ['BEECODEAI_ENV', originalEnv],
    ['BEECODEAI_DIR', originalDir],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(dir, { recursive: true, force: true })
})

function seed(sessionId: number, cursor: number, sessionCreatedAt: number | null): void {
  const db = database.getDatabase()
  checkpoints.bindSessionCheckpoint(db, {
    sessionId,
    taskId: 7,
    agentId: 9,
    runtimeType: 'claude',
    runtimeSessionId: `runtime-${sessionId}`,
    sessionCreatedAt,
  })
  if (cursor > 0) checkpoints.advanceConsumedEventId(db, sessionId, cursor)
}

function client(page: { items: unknown[]; watermark?: number }) {
  return { catchUpTaskEvents: async () => page } as never
}

describe('session local data reconciliation', () => {
  it('lowers the cursor only when the server watermark is behind', () => {
    const db = database.getDatabase()
    seed(41, 39, 1700)
    checkpoints.lowerConsumedEventId(db, 41, 20)
    expect(checkpoints.getSessionCheckpoint(db, 41)?.lastConsumedEventId).toBe(20)
    checkpoints.lowerConsumedEventId(db, 41, 30)
    expect(checkpoints.getSessionCheckpoint(db, 41)?.lastConsumedEventId).toBe(20)
    expect(() => checkpoints.lowerConsumedEventId(db, 41, -1)).toThrow()
  })

  it('renames the message store in place and is idempotent', async () => {
    const store = paths.sessionStorePath(7, 41)
    await mkdir(dirname(store), { recursive: true })
    await writeFile(store, 'db')
    await writeFile(`${store}-wal`, 'wal')
    await writeFile(`${store}.writer-lease`, 'lease')

    const stale = localData.renameStaleSessionStore(7, 41, 1700)
    expect(existsSync(store)).toBe(false)
    expect(existsSync(stale)).toBe(true)
    expect(existsSync(`${stale}-wal`)).toBe(true)
    expect(existsSync(`${stale}.writer-lease`)).toBe(true)

    // 重试（目标已存在）不抛错，也不覆盖。
    expect(() => localData.renameStaleSessionStore(7, 41, 1700)).not.toThrow()
  })

  it('reconciles a reset by renaming first and then deleting the checkpoint', async () => {
    const db = database.getDatabase()
    seed(41, 39, 1700)
    const store = paths.sessionStorePath(7, 41)
    await mkdir(dirname(store), { recursive: true })
    await writeFile(store, 'db')

    localData.reconcileLocalSessionData(db, {
      sessionId: 41,
      taskId: 7,
      action: { kind: 'reset', reason: 'identity-mismatch' },
      staleLabel: 1700,
    })
    expect(checkpoints.getSessionCheckpoint(db, 41)).toBeUndefined()
    expect(existsSync(`${store.replace(/\.sqlite$/, `.stale-1700.sqlite`)}`)).toBe(true)
  })
})

describe('session recovery classification', () => {
  it('resets when the session identity differs', async () => {
    seed(41, 5, 1700)
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [], watermark: 10 }) },
      { sessionId: 41, taskId: 7, agentId: 9, createdAt: 1800 },
    )
    expect(result).toEqual({
      hasWork: true,
      action: { kind: 'reset', reason: 'identity-mismatch' },
    })
  })

  it('only lowers the cursor for the same session when the cursor is ahead', async () => {
    seed(41, 39, 1700)
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [], watermark: 20 }) },
      { sessionId: 41, taskId: 7, agentId: 9, createdAt: 1700 },
    )
    expect(result).toEqual({ hasWork: false, action: { kind: 'lower', watermark: 20 } })
  })

  it('resets unknown-identity rows that overflow the server watermark', async () => {
    seed(41, 39, null)
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [], watermark: 20 }) },
      { sessionId: 41, taskId: 7, agentId: 9, createdAt: 1700 },
    )
    expect(result).toEqual({
      hasWork: true,
      action: { kind: 'reset', reason: 'unknown-identity-overflow' },
    })
  })

  it('still starts when the cursor is ahead but a turn was left unfinished', async () => {
    seed(41, 39, 1700)
    // 读不出控制事实时按「需要续跑」处理（宁可多拉起一次也不丢工作）。
    const store = paths.sessionStorePath(7, 41)
    await mkdir(dirname(store), { recursive: true })
    await writeFile(store, 'not-a-sqlite-file')
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [], watermark: 20 }) },
      { sessionId: 41, taskId: 7, agentId: 9, createdAt: 1700 },
    )
    expect(result).toEqual({ hasWork: true, action: { kind: 'lower', watermark: 20 } })
  })

  it('resets with the old task id when ownership differs', async () => {
    seed(41, 5, 1700)
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [], watermark: 20 }) },
      { sessionId: 41, taskId: 8, agentId: 9, createdAt: 1700 },
    )
    expect(result).toEqual({
      hasWork: true,
      action: { kind: 'reset', reason: 'ownership-mismatch', staleTaskId: 7 },
    })
  })

  it('does not lower the cursor when the Server omits the watermark', async () => {
    seed(41, 39, 1700)
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [] }) },
      { sessionId: 41, taskId: 7, agentId: 9, createdAt: 1700 },
    )
    expect(result).toEqual({ hasWork: false, action: { kind: 'none' } })
  })

  it('reports work when unconsumed events exist', async () => {
    seed(41, 5, 1700)
    const result = await resume.classifySessionRecovery(
      { db: database.getDatabase(), client: () => client({ items: [{ id: 6 }], watermark: 6 }) },
      { sessionId: 41, taskId: 7, agentId: 9, createdAt: 1700 },
    )
    expect(result).toEqual({ hasWork: true, action: { kind: 'none' } })
  })
})
