/**
 * reply-reminder 集成测试 — 验证 sink-factory → checkReplyReminder → turnQueue 完整链路
 *
 * 不依赖真实 LLM，直接使用内部 API 构建 session entry 并触发 onTerminal，
 * 验证 reply-reminder 正确注入 synthetic prompt 到 turnQueue。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('reply-reminder integration: sink-factory → turnQueue', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let taskDbModule: typeof import('../../src/db/tasks.js')
  let sinkFactory: typeof import('../../src/session/sink-factory.js')
  let turnQueueModule: typeof import('../../src/session/turn-queue.js')
  let messageStoreModule: typeof import('../../src/session/message-store/sqlite-store.js')
  const stores: Array<{ close(): void }> = []

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-reply-int-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')

    dbModule = await import('../../src/db/database.js')
    taskDbModule = await import('../../src/db/tasks.js')
    sinkFactory = await import('../../src/session/sink-factory.js')
    turnQueueModule = await import('../../src/session/turn-queue.js')
    messageStoreModule = await import('../../src/session/message-store/sqlite-store.js')
  })

  afterEach(() => {
    for (const store of stores.splice(0)) store.close()
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function createTaskWithAgent(repoId: string, title: string, agentId: string) {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: repoId, title })
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare('UPDATE tasks SET agent_ids = ? WHERE id = ?')
      .run(JSON.stringify([agentId]), task.id)
    return taskDbModule.getTask(db, task.id)!
  }

  function makeMockSessionEntry(
    overrides: Partial<{
      sessionId: string
      taskId: string
      agentId: string
      runtimeType: string
    }> = {},
  ): import('../../src/session/types.js').SessionEntry {
    const turnQueue = new turnQueueModule.TurnQueue()
    const sessionId = overrides.sessionId ?? 'test-session'
    const dbPath = join(tmpDir, `${sessionId}.sqlite`)
    const writer = new messageStoreModule.SessionMessageWriter(sessionId, dbPath)
    const reader = new messageStoreModule.SessionMessageReader(sessionId, dbPath)
    stores.push({
      close: () => {
        reader.close()
        writer.close()
      },
    })
    return {
      sessionId,
      agentId: overrides.agentId ?? 'agent-a',
      taskId: overrides.taskId ?? 'task-1',
      runtimeType: overrides.runtimeType ?? 'opencode',
      session: null as never,
      turnQueue: turnQueue as never,
      buffer: {
        broadcast: () => {},
        markCompleted: () => {},
      } as never,
      messageWriter: writer,
      messageReader: reader,
      status: 'turn-running',
      lastActiveAt: Date.now(),
      lastRuntimeOutputAt: 0,
      runtimeOutputCount: 0,
    }
  }

  function makeMockCleanup() {
    const entries = new Map<string, import('../../src/session/types.js').SessionEntry>()
    return {
      entries,
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      onSessionDead: undefined,
      onTurnError: undefined,
      onStatusChange: undefined,
    }
  }

  // ========================================================================
  // 核心场景：turn 完成 → 有待回复 → push synthetic prompt
  // ========================================================================
  it('turn 完成 + 有未回复评论 → push synthetic prompt 到 turnQueue', () => {
    const task = createTaskWithAgent('repo-1', 'reply reminder int test', 'agent-a')
    // 添加未回复的 boss 评论
    // (需要在 beforeEach 的 DB 中有这条评论)
    // 我们用同步方式插入
    const db = dbModule.getDatabase()
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    const now = Date.now()
    sqlite
      .prepare(
        'INSERT INTO task_events (task_id, type, author_id, author_type, author_task_id, created_at, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(task.id, 'comment', null, 'human', null, now, 'Boss 未回复评论')

    const entry = makeMockSessionEntry({ taskId: task.id, agentId: 'agent-a' })
    const cleanup = makeMockCleanup()
    cleanup.entries.set(entry.sessionId, entry)

    const sink = sinkFactory.createBufferSink(entry, cleanup)

    // 模拟 turn 完成
    sink.onTerminal({ status: 'completed' })

    // 验证 replyReminderSent flag
    expect(entry.replyReminderSent).toBe(true)

    // 验证 turnQueue 中有 synthetic prompt
    const q = entry.turnQueue as unknown as { queue: Array<{ kind: string; text: string }> }
    expect(q.queue.length).toBe(1)
    expect(q.queue[0].kind).toBe('synthetic-prompt')
    expect(q.queue[0].text).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 核心场景：turn 完成 → 无待回复 → 不推送
  // ========================================================================
  it('turn 完成 + 无待回复评论 → 不推送', () => {
    const task = createTaskWithAgent('repo-2', 'no unreplied', 'agent-a')
    // 不添加任何评论

    const entry = makeMockSessionEntry({ taskId: task.id, agentId: 'agent-a' })
    const cleanup = makeMockCleanup()
    cleanup.entries.set(entry.sessionId, entry)

    const sink = sinkFactory.createBufferSink(entry, cleanup)
    sink.onTerminal({ status: 'completed' })

    expect(entry.replyReminderSent).toBeUndefined()
  })

  // ========================================================================
  // 安全阀：replyReminderSent=true → 跳过 + 复位
  // ========================================================================
  it('replyReminderSent=true → 跳过检查并复位', () => {
    const task = createTaskWithAgent('repo-3', 'safety valve', 'agent-a')
    const db = dbModule.getDatabase()
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare(
        'INSERT INTO task_events (task_id, type, author_id, author_type, author_task_id, created_at, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(task.id, 'comment', null, 'human', null, Date.now(), 'Boss 未回复评论')

    const entry = makeMockSessionEntry({ taskId: task.id, agentId: 'agent-a' })
    // 预设：上一轮已推送提醒
    entry.replyReminderSent = true

    const cleanup = makeMockCleanup()
    cleanup.entries.set(entry.sessionId, entry)

    const sink = sinkFactory.createBufferSink(entry, cleanup)
    sink.onTerminal({ status: 'completed' })

    // flag 应被复位
    expect(entry.replyReminderSent).toBe(false)
    // 即使有未回复评论，也不应推送（因为 flag 已跳过检查）
  })

  // ========================================================================
  // 边界：turn-error → 不触发
  // ========================================================================
  it('turn-error → 不触发 reply-reminder', () => {
    const task = createTaskWithAgent('repo-4', 'turn error', 'agent-a')
    const db = dbModule.getDatabase()
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare(
        'INSERT INTO task_events (task_id, type, author_id, author_type, author_task_id, created_at, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(task.id, 'comment', null, 'human', null, Date.now(), 'Boss 评论')

    const entry = makeMockSessionEntry({ taskId: task.id, agentId: 'agent-a' })
    const cleanup = makeMockCleanup()
    cleanup.entries.set(entry.sessionId, entry)

    const sink = sinkFactory.createBufferSink(entry, cleanup)
    sink.onTerminal({ status: 'turn-error', errorMessage: 'some error' })

    // replyReminderSent 不应被设置
    expect(entry.replyReminderSent).toBeUndefined()
    // 状态应为 turn-error
    expect(entry.status).toBe('turn-error')
  })

  // ========================================================================
  // 边界：turnQueue 已关闭 → 静默跳过
  // ========================================================================
  it('turnQueue 已关闭 → 静默跳过', () => {
    const task = createTaskWithAgent('repo-5', 'closed queue', 'agent-a')
    const db = dbModule.getDatabase()
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare(
        'INSERT INTO task_events (task_id, type, author_id, author_type, author_task_id, created_at, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(task.id, 'comment', null, 'human', null, Date.now(), 'Boss 评论')

    const entry = makeMockSessionEntry({ taskId: task.id, agentId: 'agent-a' })
    // 关闭 turnQueue
    const tq =
      entry.turnQueue as unknown as import('../../src/session/turn-queue.js').TurnQueue<unknown>
    tq.close()

    const cleanup = makeMockCleanup()
    cleanup.entries.set(entry.sessionId, entry)

    const sink = sinkFactory.createBufferSink(entry, cleanup)
    // 不应抛异常
    expect(() => sink.onTerminal({ status: 'completed' })).not.toThrow()
  })

  // ========================================================================
  // 端到端：通过 consumeEvents 验证 synthetic prompt 能被正确 drain
  // ========================================================================
  it('端到端：synthetic prompt 通过 consumeEvents 产出提醒文本', async () => {
    const task = createTaskWithAgent('repo-6', 'e2e chain', 'agent-a')
    const db = dbModule.getDatabase()
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare(
        'INSERT INTO task_events (task_id, type, author_id, author_type, author_task_id, created_at, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(task.id, 'comment', null, 'human', null, Date.now(), 'Boss 未回复评论')

    // 也需要 session 记录
    sqlite
      .prepare(
        'INSERT INTO sessions (id, task_id, agent_id, workdir, runtime_type, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('test-session-e2e', task.id, 'agent-a', '/tmp', 'opencode', Date.now())

    const entry = makeMockSessionEntry({
      sessionId: 'test-session-e2e',
      taskId: task.id,
      agentId: 'agent-a',
      runtimeType: 'opencode',
    })
    const cleanup = makeMockCleanup()
    cleanup.entries.set(entry.sessionId, entry)

    const sink = sinkFactory.createBufferSink(entry, cleanup)

    // 触发 turn 完成
    sink.onTerminal({ status: 'completed' })

    // 验证 replyReminderSent
    expect(entry.replyReminderSent).toBe(true)

    // 通过 consumeEvents drain turnQueue
    const tq = entry.turnQueue as unknown as import('../../src/session/turn-queue.js').TurnQueue<
      import('../../src/session/turn-queue.js').QueuedTaskEvent
    >
    tq.close()

    const { consumeEvents } = await import('../../src/services/event-consumer.js')
    const gen = consumeEvents({
      sessionId: 'test-session-e2e',
      agentId: 'agent-a',
      turnQueue: tq,
      firstPromptContext: {
        task: {
          id: task.id,
          title: task.title,
          workflow_stage: 'discussing',
          privileged_mode: false,
          is_recurring: false,
          recurrence_rule: null,
        },
        repoCredentialIds: [],
        isResume: false,
      },
    })

    const batches: Array<{ text: string; maxEventId: number }> = []
    for await (const batch of gen) {
      batches.push({ text: batch.text, maxEventId: batch.maxEventId })
      batch.commit()
    }

    // 应产出 1 个 batch（仅含 synthetic prompt）
    expect(batches.length).toBe(1)
    expect(batches[0].text).toContain('beecodeai comment create')
    // maxEventId 不应推进（synthetic-only）
    expect(batches[0].maxEventId).toBe(0)
  })
})
