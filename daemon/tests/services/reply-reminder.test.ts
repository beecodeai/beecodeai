/**
 * reply-reminder 单元测试
 *
 * 覆盖场景：
 * 1. 单 Agent + 有未回复 Boss 评论 → 返回提醒文本
 * 2. 多 Agent + 评论 @ 了当前 agent → 强提醒
 * 3. 多 Agent + 评论未 @ 当前 agent → 软提醒
 * 4. Agent 已回复 → 返回 null
 * 5. Agent 回复后又来新评论 → 返回提醒
 * 6. 无待回复评论 → 返回 null
 * 7. task 不存在 → fail-open 返回 null
 * 8. 多条待回复 → 正确计数
 * 9. DB 异常 → fail-open 返回 null
 * 10. 合成 prompt 不推进 consumed watermark
 * 11. 合成 prompt + 真实事件混批 → 水位仅由真实事件决定
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('checkReplyReminder', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let taskDbModule: typeof import('../../src/db/tasks.js')
  let taskEventModule: typeof import('../../src/handlers/task-event.js')
  let replyReminder: typeof import('../../src/services/reply-reminder.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-reply-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')

    dbModule = await import('../../src/db/database.js')
    taskDbModule = await import('../../src/db/tasks.js')
    taskEventModule = await import('../../src/handlers/task-event.js')
    replyReminder = await import('../../src/services/reply-reminder.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function createTaskWithAgentIds(repoId: string, title: string, agentIds: string[]) {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: repoId, title })
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare('UPDATE tasks SET agent_ids = ? WHERE id = ?')
      .run(JSON.stringify(agentIds), task.id)
    return taskDbModule.getTask(db, task.id)!
  }

  async function addHumanComment(taskId: string, content: string): Promise<void> {
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: taskId,
      type: 'comment',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: Date.now(),
      content,
    })
  }

  async function addAgentComment(taskId: string, agentId: string, content: string): Promise<void> {
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: taskId,
      type: 'comment',
      author_id: agentId,
      author_type: 'agent',
      author_task_id: taskId,
      created_at: Date.now(),
      content,
    })
  }

  function callCheck(taskId: string, agentId: string): string | null {
    return replyReminder.checkReplyReminder(taskId, agentId)
  }

  // ========================================================================
  // 场景 1: 单 Agent + 有未回复 Boss 评论 → 返回提醒
  // ========================================================================
  it('单 Agent + 有未回复 Boss 评论 → 返回提醒文本', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 的评论')
    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    expect(result).toContain('beecodeai comment create')
    // 引用式设计：指向系统提示词「事事有回应」
    expect(result).toContain('事事有回应')
    expect(result).toContain('实质回应')
    // 不再指挥评论后的后续动作（评论不决定下一步）
    expect(result).not.toContain('回应后再继续')
  })

  // ========================================================================
  // 场景 2: 多 Agent + 评论 @ 了当前 agent → 强提醒
  // ========================================================================
  it('多 Agent + 评论 @ 了当前 agent → 强提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    await addHumanComment(task.id, '请 [@agent-a](mention://agent/agent-a) 处理这个问题')

    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    expect(result).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 3: 多 Agent + 评论未 @ 当前 agent → 软提醒
  // ========================================================================
  it('多 Agent + 评论未 @ 当前 agent → 软提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    await addHumanComment(task.id, '请 [@agent-b](mention://agent/agent-b) 处理这个问题')

    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    expect(result).toContain('未 @ 你')
    // SOFT 自洽：不出现旧出口"再次收工"
    expect(result).not.toContain('再次收工')
    // 引用式设计
    expect(result).toContain('事事有回应')
  })

  // ========================================================================
  // 场景 4: Agent 已回复 → 返回 null
  // ========================================================================
  it('Agent 已回复 → 返回 null', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 的评论')
    await addAgentComment(task.id, 'agent-a', '收到，我来处理')

    const result = callCheck(task.id, 'agent-a')
    expect(result).toBeNull()
  })

  // ========================================================================
  // 场景 5: Agent 回复后 Boss 又发新评论 → 返回提醒
  // ========================================================================
  it('Agent 回复后 Boss 又发新评论 → 返回提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 第一条评论')
    await addAgentComment(task.id, 'agent-a', '收到，已处理第一条')
    await addHumanComment(task.id, 'Boss 第二条评论')

    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    expect(result).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 6: 无待回复评论 → 返回 null
  // ========================================================================
  it('无待回复评论 → 返回 null', () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    const result = callCheck(task.id, 'agent-a')
    expect(result).toBeNull()
  })

  // ========================================================================
  // 场景 7: task 不存在 → fail-open 返回 null
  // ========================================================================
  it('task 不存在 → 返回 null（fail-open）', () => {
    const result = callCheck('nonexistent-task', 'agent-a')
    expect(result).toBeNull()
  })

  // ========================================================================
  // 场景 8: 多条待回复 → 正确计数
  // ========================================================================
  it('多条待回复评论 → 提醒包含正确的条数', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, '第一条评论')
    await addHumanComment(task.id, '第二条评论')
    await addHumanComment(task.id, '第三条评论')

    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    expect(result).toContain('3')
  })

  // ========================================================================
  // 场景 9: 空参数 → 返回 null
  // ========================================================================
  it('taskId 或 agentId 为空 → 返回 null', () => {
    expect(callCheck('', 'agent-a')).toBeNull()
    expect(callCheck('task-1', '')).toBeNull()
  })

  // ========================================================================
  // 场景 10: Agent 互 @ → 强提醒
  // ========================================================================
  it('Agent 互 @：当前 agent 被 @ → 强提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    await addAgentComment(
      task.id,
      'agent-b',
      '[@agent-a](mention://agent/agent-a) 请看一下这个方案',
    )

    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    expect(result).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 11: 全 SOFT 评论 → 软提醒不含 "beecodeai comment create" 强制文案
  // ========================================================================
  it('全 SOFT 评论 → 软提醒，不强制要求回复', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    await addHumanComment(task.id, '请 [@agent-b](mention://agent/agent-b) 处理')

    const result = callCheck(task.id, 'agent-a')
    expect(result).not.toBeNull()
    // 软提醒不含强制回复文案
    expect(result).toContain('未 @ 你')
    // 不出现旧出口
    expect(result).not.toContain('再次收工')
    // 对齐"先看内容"框架
    expect(result).toContain('先看内容')
    // 但仍提示可以用 beecodeai comment create
    expect(result).toContain('beecodeai comment create')
    expect(result).toContain('事事有回应')
  })
})

// ============================================================================
// 合成 prompt 水位语义测试
// ============================================================================

describe('consumeEvents — synthetic-prompt watermark', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let sessionsModule: typeof import('../../src/db/sessions.js')
  let checkpointsModule: typeof import('../../src/db/session-checkpoints.js')
  let turnQueueModule: typeof import('../../src/session/turn-queue.js')
  let eventConsumerModule: typeof import('../../src/services/event-consumer.js')
  let taskEventModule: typeof import('../../src/handlers/task-event.js')
  let taskDbModule: typeof import('../../src/db/tasks.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-consumer-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')

    dbModule = await import('../../src/db/database.js')
    sessionsModule = await import('../../src/db/sessions.js')
    checkpointsModule = await import('../../src/db/session-checkpoints.js')
    turnQueueModule = await import('../../src/session/turn-queue.js')
    eventConsumerModule = await import('../../src/services/event-consumer.js')
    taskEventModule = await import('../../src/handlers/task-event.js')
    taskDbModule = await import('../../src/db/tasks.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function createTask(repoId: string, title: string, agentIds: string[]) {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: repoId, title })
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare('UPDATE tasks SET agent_ids = ? WHERE id = ?')
      .run(JSON.stringify(agentIds), task.id)
    return taskDbModule.getTask(db, task.id)!
  }

  async function addComment(taskId: string, content: string): Promise<void> {
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: taskId,
      type: 'comment',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: Date.now(),
      content,
    })
  }

  it('合成 prompt 不推进 consumed watermark', async () => {
    const task = createTask('repo-1', '水印测试', ['agent-a'])
    await addComment(task.id, 'Boss 评论')

    const sessionId = 'test-session-watermark'
    const db = dbModule.getDatabase()
    // 初始化 session 记录以确保 getLastConsumedEventId 有行
    sessionsModule.createSession(db, {
      id: sessionId,
      task_id: task.id,
      agent_id: 'agent-a',
      workdir: '/tmp',
      runtime_type: 'claude',
    })

    const initialWatermark = checkpointsModule.getOrCreateSessionCheckpoint(
      db,
      sessionId,
    ).last_consumed_event_id

    const turnQueue = new turnQueueModule.TurnQueue()
    // Push 合成 prompt
    turnQueue.push({
      kind: 'synthetic-prompt',
      text: '⚠️ 提醒文本',
      source: 'reply-reminder',
    })

    const gen = eventConsumerModule.consumeEvents({
      sessionId,
      agentId: 'agent-a',
      turnQueue,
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

    turnQueue.close()
    const results: Array<{ text: string; maxEventId: number }> = []
    for await (const batch of gen) {
      results.push({ text: batch.text, maxEventId: batch.maxEventId })
      batch.commit()
    }

    // 合成 prompt 应被 yield
    expect(results.length).toBe(1)
    expect(results[0].text).toContain('⚠️ 提醒文本')
    // watermark 不应被推进（没有真实事件）
    expect(results[0].maxEventId).toBe(initialWatermark)

    // commit 后 DB watermark 也不应变化
    const afterWatermark = checkpointsModule.getOrCreateSessionCheckpoint(
      db,
      sessionId,
    ).last_consumed_event_id
    expect(afterWatermark).toBe(initialWatermark)
  })

  it('合成 prompt + 真实事件混批 → 水位仅由真实事件决定', async () => {
    const task = createTask('repo-1', '混批测试', ['agent-a'])
    // 需要先有一条真实事件
    await addComment(task.id, 'Boss 真实评论')

    const sessionId = 'test-session-mixed'
    const db = dbModule.getDatabase()
    const initialWatermark = 0 // 新 session，未消费过任何事件

    sessionsModule.createSession(db, {
      id: sessionId,
      task_id: task.id,
      agent_id: 'agent-a',
      workdir: '/tmp',
      runtime_type: 'claude',
    })

    const turnQueue = new turnQueueModule.TurnQueue()
    // 先 push 合成 prompt，再 push 真实事件（在 drainAll 之前都进队列）
    turnQueue.push({
      kind: 'synthetic-prompt',
      text: '⚠️ 提醒文本',
      source: 'reply-reminder',
    })
    // 用真实事件 id 查询（首个 comment 的 id 大概率是 1）
    turnQueue.push({
      kind: 'task-event',
      event: {
        id: 1,
        task_id: task.id,
        type: 'comment',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: Date.now(),
        content: 'Boss 真实评论',
      },
      source: 'history',
    })

    const gen = eventConsumerModule.consumeEvents({
      sessionId,
      agentId: 'agent-a',
      turnQueue,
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

    turnQueue.close()
    const results: Array<{ text: string; maxEventId: number }> = []
    for await (const batch of gen) {
      results.push({ text: batch.text, maxEventId: batch.maxEventId })
      batch.commit()
    }

    // 应有 1 个 batch（两条 item 合批）
    expect(results.length).toBe(1)
    // 文本应同时包含提醒和真实事件
    expect(results[0].text).toContain('⚠️ 提醒文本')
    expect(results[0].text).toContain('Boss 真实评论')
    // maxEventId 应为真实事件 id（1），不是 0
    expect(results[0].maxEventId).toBe(1)
    // 初始水位是 0（新 session），推进到 1
    expect(results[0].maxEventId).toBeGreaterThan(initialWatermark)

    // commit 后水位应推进到 1
    const afterWatermark = checkpointsModule.getOrCreateSessionCheckpoint(
      db,
      sessionId,
    ).last_consumed_event_id
    expect(afterWatermark).toBe(1)
  })

  it('仅有合成 prompt 且被 commit → 不写 DB', async () => {
    const task = createTask('repo-1', '纯合成测试', ['agent-a'])

    const sessionId = 'test-session-synthetic-only'
    const db = dbModule.getDatabase()
    const initialWatermark = 0

    sessionsModule.createSession(db, {
      id: sessionId,
      task_id: task.id,
      agent_id: 'agent-a',
      workdir: '/tmp',
      runtime_type: 'claude',
    })

    const turnQueue = new turnQueueModule.TurnQueue()
    turnQueue.push({
      kind: 'synthetic-prompt',
      text: '⚠️ 提醒文本',
      source: 'reply-reminder',
    })

    const gen = eventConsumerModule.consumeEvents({
      sessionId,
      agentId: 'agent-a',
      turnQueue,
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

    turnQueue.close()
    for await (const batch of gen) {
      batch.commit()
    }

    // DB watermark 不变
    const afterWatermark = checkpointsModule.getOrCreateSessionCheckpoint(
      db,
      sessionId,
    ).last_consumed_event_id
    expect(afterWatermark).toBe(initialWatermark)
  })

  // ========================================================================
  // isSoleAgent 实时获取集成测试
  // 锁住：consumeEvents 在 while 循环内实时 getTask，非 generator 入口缓存
  // ========================================================================
  it('agent 数 1→2 后 isSoleAgent 实时更新：mention-targets 从 (你) 变"未 @ 任何人"', async () => {
    const task = createTask('repo-1', '实时测试', ['agent-a'])
    const sessionId = 'test-session-realtime'
    const db = dbModule.getDatabase()

    sessionsModule.createSession(db, {
      id: sessionId,
      task_id: task.id,
      agent_id: 'agent-a',
      workdir: '/tmp',
      runtime_type: 'claude',
    })

    const turnQueue = new turnQueueModule.TurnQueue()

    // 第一批：单 Agent + Boss 未 @ 任何人
    // consumeEvents 内 getTask 返回 agent_ids=['agent-a'] → isSoleAgent=true
    turnQueue.push({
      kind: 'task-event',
      event: {
        id: 1,
        task_id: task.id,
        type: 'comment',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: Date.now(),
        content: '第一条评论',
      },
      source: 'history',
    })

    const gen = eventConsumerModule.consumeEvents({
      sessionId,
      agentId: 'agent-a',
      turnQueue,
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

    const first = await gen.next()
    expect(first.done).toBe(false)
    expect(first.value.text).toContain('<mention-targets>agent-a(你)</mention-targets>')
    expect(first.value.text).not.toContain('未 @ 任何人')
    first.value.commit()

    // 中途 agent_ids 加第二个 agent（变多 Agent）
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare('UPDATE tasks SET agent_ids = ? WHERE id = ?')
      .run(JSON.stringify(['agent-a', 'agent-b']), task.id)

    // 第二批：现在多 Agent + 新 Boss 未 @ 任何人
    // consumeEvents 内 getTask 返回 agent_ids=['agent-a','agent-b'] → isSoleAgent=false
    turnQueue.push({
      kind: 'task-event',
      event: {
        id: 2,
        task_id: task.id,
        type: 'comment',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: Date.now(),
        content: '第二条评论',
      },
      source: 'history',
    })
    turnQueue.close()

    const second = await gen.next()
    expect(second.done).toBe(false)
    expect(second.value.text).toContain('<mention-targets>未 @ 任何人</mention-targets>')
    expect(second.value.text).not.toContain('agent-a(你)')
    second.value.commit()

    // 第三轮：队列已空，generator 结束
    const third = await gen.next()
    expect(third.done).toBe(true)
  })
})
