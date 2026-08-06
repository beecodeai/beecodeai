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
import {
  createTask,
  getTask,
  listAutoFollowUpCandidates,
  type TaskRow,
  updateTaskAutoFollowUp,
  updateTaskAutoFollowUpActivityAt,
} from '../../src/db/tasks'
import { handleTaskEventSync } from '../../src/handlers/task-event'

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
    expect(fetched!.auto_follow_up_enabled).toBe(false)
    expect(fetched!.auto_follow_up_last_activity_at).toBeNull()
    expect(fetched!.workflow_stage).toBe('discussing')
  })

  it('自动跟进开关和调度水位在 SQLite 中持久化并可恢复扫描', () => {
    const created = createTask(db, { repo_id: 'repo1', title: 'Follow up' })
    sqlite
      .prepare(
        'UPDATE tasks SET agent_ids = ?, executor_agent_id = ?, reviewer_agent_id = ?, stage = ? WHERE id = ?',
      )
      .run('["executor","reviewer"]', 'executor', 'reviewer', 'developing', created.id)

    const enabled = updateTaskAutoFollowUp(db, created.id, true, 1_000)
    expect(enabled).toMatchObject({
      auto_follow_up_enabled: true,
      auto_follow_up_last_activity_at: 1_000,
    })
    expect(listAutoFollowUpCandidates(db, 999)).toEqual([])
    expect(listAutoFollowUpCandidates(db, 1_000).map((task) => task.id)).toEqual([created.id])

    const reopenedDb = drizzle({ client: sqlite, schema })
    expect(getTask(reopenedDb, created.id)).toMatchObject({
      auto_follow_up_enabled: true,
      auto_follow_up_last_activity_at: 1_000,
    })

    const updatedAt = getTask(db, created.id)?.updated_at
    updateTaskAutoFollowUpActivityAt(db, created.id, 2_000)
    expect(getTask(db, created.id)).toMatchObject({
      auto_follow_up_last_activity_at: 2_000,
      updated_at: updatedAt,
    })
  })

  it('只有 Agent 评论通过真实事件提交重置计时，system 提醒不会冒充进展', () => {
    const created = createTask(db, { repo_id: 'repo1', title: 'Projection' })
    sqlite
      .prepare(
        'UPDATE tasks SET agent_ids = ?, executor_agent_id = ?, reviewer_agent_id = ?, stage = ? WHERE id = ?',
      )
      .run('["executor"]', 'executor', 'executor', 'developing', created.id)
    updateTaskAutoFollowUp(db, created.id, true, 1_000)

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'comment',
        author_id: null,
        author_type: 'system',
        author_task_id: null,
        created_at: 2_000,
        content: 'reminder',
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(1_000)

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 2_500,
        content: 'Boss note',
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(1_000)

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'comment',
        author_id: 'other-agent',
        author_type: 'agent',
        author_task_id: 'another-task',
        created_at: 3_000,
        content: 'progress',
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(3_000)
  })

  it('生命周期暂停保留开关，恢复和执行者换人都从事件时间重新计时', () => {
    const created = createTask(db, { repo_id: 'repo1', title: 'Lifecycle' })
    sqlite
      .prepare(
        'UPDATE tasks SET agent_ids = ?, executor_agent_id = ?, reviewer_agent_id = ?, stage = ? WHERE id = ?',
      )
      .run('["executor","next"]', 'executor', 'next', 'developing', created.id)
    updateTaskAutoFollowUp(db, created.id, true, 1_000)

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'task_closed',
        author_id: 'boss',
        author_type: 'human',
        created_at: 2_000,
      },
      db,
    )
    expect(getTask(db, created.id)).toMatchObject({
      auto_follow_up_enabled: true,
      auto_follow_up_last_activity_at: null,
    })

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'task_reopened',
        author_id: 'boss',
        author_type: 'human',
        created_at: 3_000,
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(3_000)

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'agents_updated',
        author_id: 'boss',
        author_type: 'human',
        created_at: 4_000,
        changes: [
          {
            action: 'assign_role',
            role: 'executor',
            from_agent_id: 'executor',
            to_agent_id: 'next',
          },
        ],
      },
      db,
    )
    expect(getTask(db, created.id)).toMatchObject({
      executor_agent_id: 'next',
      auto_follow_up_last_activity_at: 4_000,
    })

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'agents_updated',
        author_id: 'boss',
        author_type: 'human',
        created_at: 4_500,
        changes: [
          {
            action: 'pause_agent',
            agent_id: 'next',
            from_status: 'active',
            to_status: 'paused',
          },
        ],
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBeNull()

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'agents_updated',
        author_id: 'boss',
        author_type: 'human',
        created_at: 5_000,
        changes: [
          {
            action: 'resume_agent',
            agent_id: 'next',
            from_status: 'paused',
            to_status: 'active',
          },
        ],
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(5_000)

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'workflow_action',
        author_id: 'boss',
        author_type: 'human',
        created_at: 6_000,
        workflow_action: 'accept',
        old_stage: 'acceptance',
        new_stage: 'done',
        content: '完成任务',
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBeNull()

    handleTaskEventSync(
      {
        id: 0,
        task_id: created.id,
        type: 'workflow_action',
        author_id: 'boss',
        author_type: 'human',
        created_at: 7_000,
        workflow_action: 'rediscuss',
        old_stage: 'done',
        new_stage: 'discussing',
        content: '重新打开',
      },
      db,
    )
    expect(getTask(db, created.id)?.auto_follow_up_last_activity_at).toBe(7_000)
  })

  it('重复任务的空 workflow_stage 对外解析为 developing，但数据库不回填', () => {
    const created = createTask(db, {
      repo_id: 'repo1',
      title: 'Recurring',
      is_recurring: true,
    })

    expect(created.workflow_stage).toBe('developing')
    const raw = sqlite.prepare('SELECT workflow_stage FROM tasks WHERE id = ?').get(created.id) as {
      workflow_stage: string | null
    }
    expect(raw.workflow_stage).toBeNull()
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
