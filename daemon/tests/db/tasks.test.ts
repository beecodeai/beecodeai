/**
 * tasks.ts 数据库操作测试 — createTask 并发安全 + 唯一索引兜底
 *
 * 覆盖：
 * - createTask 在事务中分配 num 不重复
 * - createTask 在同一 repo 下 num 单调递增
 * - (repo_id, num) UNIQUE 索引阻止重复插入（数据库层面兜底）
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as schema from '../../src/db/schema'
import { createTask, getTask, type TaskRow } from '../../src/db/tasks'

const MIGRATIONS_DIR = join(process.cwd(), 'drizzle')

function createTestDb(dbPath: string) {
  const sqlite = new Database(dbPath)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('synchronous = NORMAL')

  const db = drizzle({ client: sqlite, schema })
  migrate(db, { migrationsFolder: MIGRATIONS_DIR })

  return { db, sqlite }
}

describe('createTask', () => {
  let tmpDir: string
  let tmpDbPath: string
  let db: ReturnType<typeof drizzle<typeof schema>>
  let sqlite: Database.Database

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-tasks-'))
    tmpDbPath = join(tmpDir, 'test.db')
    const test = createTestDb(tmpDbPath)
    db = test.db
    sqlite = test.sqlite
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('同一 repo 下 createTask 分配自增 num，无重复', () => {
    const t1 = createTask(db, { repo_id: 'repo1', title: 'Task 1' })
    const t2 = createTask(db, { repo_id: 'repo1', title: 'Task 2' })
    const t3 = createTask(db, { repo_id: 'repo1', title: 'Task 3' })

    expect(t1.id).toBe('repo1_1')
    expect(t1.num).toBe(1)
    expect(t2.id).toBe('repo1_2')
    expect(t2.num).toBe(2)
    expect(t3.id).toBe('repo1_3')
    expect(t3.num).toBe(3)
  })

  it('不同 repo 的 num 独立计数', () => {
    const tA1 = createTask(db, { repo_id: 'repoA', title: 'A1' })
    const tB1 = createTask(db, { repo_id: 'repoB', title: 'B1' })
    const tA2 = createTask(db, { repo_id: 'repoA', title: 'A2' })

    expect(tA1.id).toBe('repoA_1')
    expect(tB1.id).toBe('repoB_1')
    expect(tA2.id).toBe('repoA_2')
  })

  it('创建的 task 可以通过 getTask 读取', () => {
    const created = createTask(db, { repo_id: 'repo1', title: 'Readable' })
    const fetched = getTask(db, created.id)

    expect(fetched).toBeDefined()
    expect(fetched!.id).toBe(created.id)
    expect(fetched!.num).toBe(1)
    expect(fetched!.title).toBe('Readable')
    expect(fetched!.status).toBe('open')
  })

  it('(repo_id, num) 唯一索引阻止重复插入', () => {
    // 先正常创建一个
    createTask(db, { repo_id: 'repo1', title: 'First' })

    // 尝试用相同的 (repo_id, num) 直接插入（绕过 createTask 的 num 分配逻辑）
    expect(() => {
      sqlite
        .prepare(
          `INSERT INTO tasks (id, num, repo_id, title, status, agent_ids, paused_agent_ids, recurring_agent_ids, created_at, updated_at, is_recurring)
           VALUES (?, ?, ?, ?, 'open', '[]', '[]', '[]', ?, ?, 0)`,
        )
        .run('repo1_1_dup', 1, 'repo1', 'Duplicate', Date.now(), Date.now())
    }).toThrow(/UNIQUE/)
  })

  it('createTask 在 transaction 中能正确看到前一个 createTask 分配的 num', () => {
    // 模拟 handler 事务模式：外层 transaction 内两次 createTask
    const results = db.transaction((tx) => {
      const t1 = createTask(tx as unknown as typeof db, {
        repo_id: 'repo1',
        title: 'Inner 1',
      })
      const t2 = createTask(tx as unknown as typeof db, {
        repo_id: 'repo1',
        title: 'Inner 2',
      })
      return [t1, t2] as TaskRow[]
    })

    expect(results[0].id).toBe('repo1_1')
    expect(results[1].id).toBe('repo1_2')
    expect(results[0].num).toBe(1)
    expect(results[1].num).toBe(2)
  })
})
