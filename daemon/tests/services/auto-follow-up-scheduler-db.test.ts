import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DrizzleDb } from '../../src/db/database'
import * as schema from '../../src/db/schema'

const databaseHolder = vi.hoisted(() => ({ db: undefined as DrizzleDb | undefined }))
vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => {
    if (!databaseHolder.db) throw new Error('test database is not ready')
    return databaseHolder.db
  }),
}))
vi.mock('../../src/handlers/broadcast.js', () => ({ broadcastTaskEvent: vi.fn() }))
const coordinator = vi.hoisted(() => ({
  onTaskEventsCommitted: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/services/task-session-coordinator.js', () => ({
  getTaskSessionCoordinator: vi.fn(() => coordinator),
}))

import { createTask, getTask, updateTaskAutoFollowUp } from '../../src/db/tasks'
import { listTaskEvents } from '../../src/handlers/task-event'
import {
  AUTO_FOLLOW_UP_PROMPT,
  runAutoFollowUpOnce,
} from '../../src/services/auto-follow-up-scheduler'

const MIGRATIONS_DIR = join(process.cwd(), 'drizzle')
const ctx = { registry: {} as never, requestId: 'test' }

describe('auto follow-up scheduler with SQLite', () => {
  let sqlite: Database.Database
  let db: DrizzleDb

  beforeEach(() => {
    sqlite = new Database(':memory:')
    db = drizzle({ client: sqlite, schema })
    migrate(db, { migrationsFolder: MIGRATIONS_DIR })
    databaseHolder.db = db
    coordinator.onTaskEventsCommitted.mockClear()
  })

  afterEach(() => {
    databaseHolder.db = undefined
    sqlite.close()
    vi.restoreAllMocks()
  })

  it('persists one system reminder per complete interval without treating it as Agent activity', async () => {
    const created = createTask(db, { repo_id: 'repo', title: 'Follow up' })
    sqlite
      .prepare(
        'UPDATE tasks SET agent_ids = ?, executor_agent_id = ?, reviewer_agent_id = ?, stage = ? WHERE id = ?',
      )
      .run('["executor","reviewer"]', 'executor', 'reviewer', 'developing', created.id)
    sqlite.prepare('UPDATE tasks SET is_recurring = 1 WHERE id = ?').run(created.id)
    updateTaskAutoFollowUp(db, created.id, true, 100)

    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    await runAutoFollowUpOnce(ctx, 500)

    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(1_000)
    let events = listTaskEvents(created.id)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      author_type: 'system',
      content: AUTO_FOLLOW_UP_PROMPT.replaceAll('{executor}', 'executor'),
    })

    vi.spyOn(Date, 'now').mockReturnValue(1_499)
    await runAutoFollowUpOnce(ctx, 500)
    expect(listTaskEvents(created.id)).toHaveLength(1)

    vi.spyOn(Date, 'now').mockReturnValue(1_500)
    await runAutoFollowUpOnce(ctx, 500)
    events = listTaskEvents(created.id)
    expect(events).toHaveLength(2)
    expect(coordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(2)
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 })
  })
})
