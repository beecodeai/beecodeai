/**
 * Sessions DB 操作测试 — ended_reason 相关行为
 */
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DrizzleDb } from '../../src/db/database'
import * as schema from '../../src/db/schema'
import { abandonSession, closeSession, createSession, openSession } from '../../src/db/sessions'

function createTestDb(): DrizzleDb {
  const sqlite = new Database(':memory:')
  // 手动建表
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      workdir TEXT NOT NULL,
      runtime_type TEXT NOT NULL DEFAULT 'claude',
      runtime_session_id TEXT,
      last_consumed_event_id INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      ended_at INTEGER,
      ended_reason TEXT
    )
  `)
  return drizzle(sqlite, { schema })
}

describe('abandonSession', () => {
  let db: DrizzleDb

  beforeEach(() => {
    db = createTestDb()
  })

  afterEach(() => {
    ;(db as unknown as { $client: Database.Database }).$client.close()
  })

  it('should set ended_at and ended_reason=abandoned for active session', () => {
    const session = createSession(db, {
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp',
      runtime_type: 'claude',
    })
    expect(session.ended_at).toBeNull()
    expect(session.ended_reason).toBeNull()

    const abandoned = abandonSession(db, 's1')
    expect(abandoned).toBeDefined()
    expect(abandoned!.ended_at).not.toBeNull()
    expect(abandoned!.ended_reason).toBe('abandoned')
  })

  it('should keep existing ended_at and set ended_reason=abandoned for already-ended session', () => {
    const _s = createSession(db, { id: 's2', task_id: 't1', agent_id: 'a1', workdir: '/tmp' })
    const closed = closeSession(db, 's2')!
    const originalEndedAt = closed.ended_at

    const abandoned = abandonSession(db, 's2')
    expect(abandoned!.ended_at).toBe(originalEndedAt)
    expect(abandoned!.ended_reason).toBe('abandoned')
  })
})

describe('openSession', () => {
  let db: DrizzleDb

  beforeEach(() => {
    db = createTestDb()
  })

  afterEach(() => {
    ;(db as unknown as { $client: Database.Database }).$client.close()
  })

  it('should clear both ended_at and ended_reason on reopen', () => {
    // 创建并关闭 session（ended_reason='closed'）
    const _s = createSession(db, { id: 's1', task_id: 't1', agent_id: 'a1', workdir: '/tmp' })
    closeSession(db, 's1')
    // 手动设 ended_reason
    const sqlite = (db as unknown as { $client: Database.Database }).$client
    sqlite.prepare('UPDATE sessions SET ended_reason = ? WHERE id = ?').run('closed', 's1')

    const reopened = openSession(db, 's1')
    expect(reopened).toBeDefined()
    expect(reopened!.ended_at).toBeNull()
    expect(reopened!.ended_reason).toBeNull()
  })

  it('should clear ended_reason=failed on reopen', () => {
    const _s = createSession(db, { id: 's1', task_id: 't1', agent_id: 'a1', workdir: '/tmp' })
    closeSession(db, 's1')
    const sqlite = (db as unknown as { $client: Database.Database }).$client
    sqlite.prepare('UPDATE sessions SET ended_reason = ? WHERE id = ?').run('failed', 's1')

    const reopened = openSession(db, 's1')
    expect(reopened!.ended_at).toBeNull()
    expect(reopened!.ended_reason).toBeNull()
  })

  it('should not reopen an abandoned session (caller responsibility, but openSession clears anyway)', () => {
    // openSession 本身不检查 ended_reason——那是 openSessionRuntime 防御层的职责
    // 但 reopen 后 ended_reason 应被清空
    const _s = createSession(db, { id: 's1', task_id: 't1', agent_id: 'a1', workdir: '/tmp' })
    closeSession(db, 's1')
    const sqlite = (db as unknown as { $client: Database.Database }).$client
    sqlite.prepare('UPDATE sessions SET ended_reason = ? WHERE id = ?').run('abandoned', 's1')

    const reopened = openSession(db, 's1')
    expect(reopened!.ended_at).toBeNull()
    expect(reopened!.ended_reason).toBeNull()
  })
})
