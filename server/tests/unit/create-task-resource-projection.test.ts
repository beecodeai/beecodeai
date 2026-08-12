/**
 * createTask 描述资源投影回归测试
 *
 * 验证 createTask() 自动从 description 解析 credential/repo mention
 * 并写入 tasks 表字段，覆盖直接创建和 task-copy/task-recurring 路径。
 */
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DrizzleDb } from '../../src/db/database'
import { tasks } from '../../src/db/schema'
import { createTask, getTask } from '../../src/db/tasks'

function createTestDb(): { db: DrizzleDb; sqlite: Database.Database } {
  const sqlite = new Database(':memory:')
  const db = drizzle({ client: sqlite, schema: { tasks } })

  // 创建最小 tasks 表（不用完整迁移）
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      num INTEGER NOT NULL,
      repo_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      agent_ids TEXT NOT NULL DEFAULT '[]',
      last_event_id INTEGER,
      related_ids TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER,
      is_recurring INTEGER NOT NULL DEFAULT 0,
      recurrence_rule TEXT,
      dtstart INTEGER,
      last_triggered_at INTEGER,
      recurring_agent_ids TEXT NOT NULL DEFAULT '[]',
      next_run_at INTEGER,
      stage TEXT,
      workflow_stage TEXT,
      privileged_mode INTEGER NOT NULL DEFAULT 0,
      paused_agent_ids TEXT NOT NULL DEFAULT '[]',
      executor_agent_id TEXT,
      reviewer_agent_id TEXT,
      credential_ids TEXT NOT NULL DEFAULT '[]',
      referenced_repo_ids TEXT NOT NULL DEFAULT '[]',
      auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0,
      auto_follow_up_last_activity_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_repo_id_num ON tasks(repo_id, num);
  `)

  return { db: db as unknown as DrizzleDb, sqlite }
}

describe('createTask — 描述自动解析资源投影 (DB)', () => {
  let db: DrizzleDb
  let sqlite: Database.Database

  beforeEach(() => {
    const test = createTestDb()
    db = test.db
    sqlite = test.sqlite
  })

  afterEach(() => {
    sqlite.close()
  })

  it('description 含 credential + repo mention → 自动解析投影', () => {
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'Test Task',
      description:
        '参考 [@ds1](mention://credential/ds1) 和 [@repo-x](mention://repo/repo-x) 的代码',
    })

    expect(task.credential_ids).toEqual(['ds1'])
    expect(task.referenced_repo_ids).toEqual(['repo-x'])

    // 验证 DB 持久化
    const stored = getTask(db, task.id)
    expect(stored?.credential_ids).toEqual(['ds1'])
    expect(stored?.referenced_repo_ids).toEqual(['repo-x'])
  })

  it('description 无 mention → 字段为空数组', () => {
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'No Mention Task',
      description: '普通任务描述，没有 mention',
    })

    expect(task.credential_ids).toEqual([])
    expect(task.referenced_repo_ids).toEqual([])
  })

  it('无 description → 字段为空数组', () => {
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'No Desc Task',
    })

    expect(task.credential_ids).toEqual([])
    expect(task.referenced_repo_ids).toEqual([])
  })

  it('显式传 credential_ids → 覆盖默认解析（copy 语义）', () => {
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'Copy Task',
      description: '参考 [@ds1](mention://credential/ds1)',
      credential_ids: [], // 显式传空表示不要继承
    })

    expect(task.credential_ids).toEqual([])
  })

  it('显式传 referenced_repo_ids → 覆盖默认解析', () => {
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'Override Task',
      description: '参考 [@repo-x](mention://repo/repo-x)',
      referenced_repo_ids: ['repo-override'],
    })

    expect(task.referenced_repo_ids).toEqual(['repo-override'])
  })

  it('description 含多个同类型 mention → 去重投影', () => {
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'Dedup Task',
      description:
        '参考 [@ds1](mention://credential/ds1) 和 [@ds1](mention://credential/ds1) 和 [@ds2](mention://credential/ds2)',
    })

    expect(task.credential_ids).toHaveLength(2)
    expect(task.credential_ids).toContain('ds1')
    expect(task.credential_ids).toContain('ds2')
  })

  it('模拟 task-copy 路径：无显式资源字段 → 自动解析', () => {
    // task-copy 调用 createTask 时只传 description，不传 credential_ids/referenced_repo_ids
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'Copied Task',
      description: '复制的任务，参考 [@ds-legacy](mention://credential/ds-legacy)',
    })

    expect(task.credential_ids).toEqual(['ds-legacy'])
  })

  it('模拟 task-recurring 路径：重复实例自动解析', () => {
    // task-recurring 调用 createTask 时继承模板 description
    const task = createTask(db, {
      repo_id: 'repo-1',
      title: 'Recurring Instance',
      description: '定时任务，参考 [@ds-cron](mention://credential/ds-cron)',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
    })

    expect(task.credential_ids).toEqual(['ds-cron'])
  })
})
