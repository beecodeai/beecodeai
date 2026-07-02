/**
 * reply-reminder 单元测试
 *
 * 覆盖场景：
 * 1. 单 Agent + 有未回复 Boss 评论 → 强提醒 block
 * 2. 多 Agent + 评论 @ 了当前 agent → 强提醒 block
 * 3. 多 Agent + 评论未 @ 当前 agent → 软提醒 block
 * 4. Agent 已回复 → 放行
 * 5. Agent 回复后又来新评论 → 重新 block
 * 6. 无待回复评论 → 放行
 * 7. stop_hook_active=true → 放行（防死循环）
 * 8. task 不存在 → fail-open 放行
 * 9. task_created 带 content → 计入待回复
 * 10. Agent 互 @ → 强提醒 block
 * 11. 多条待回复 → 正确计数
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

// ============================================================================
// Helpers
// ============================================================================

/** 模拟 StopHookInput（主线程，无 agent_id） */
function makeStopInput(
  overrides: Partial<{
    stop_hook_active: boolean
    agent_id: string
  }> = {},
): Record<string, unknown> {
  return {
    session_id: 'test-session-001',
    transcript_path: '/tmp/test-transcript.json',
    cwd: '/home/user/project',
    hook_event_name: 'Stop' as const,
    stop_hook_active: false,
    ...overrides,
  }
}

// ============================================================================
// buildReplyReminderStopHooks（纯函数，无 DB 依赖，可静态 import）
// ============================================================================

import { buildReplyReminderStopHooks } from '../../src/services/reply-reminder'

describe('buildReplyReminderStopHooks', () => {
  it('agentId 为空 → 返回空数组', () => {
    expect(buildReplyReminderStopHooks('task-1', '')).toEqual([])
  })

  it('agentId 非空 → 返回包含 Stop hook 的数组', () => {
    const hooks = buildReplyReminderStopHooks('task-1', 'agent-a')
    expect(hooks).toHaveLength(1)
    expect(hooks[0].hooks).toHaveLength(1)
    expect(hooks[0].matcher).toBeUndefined()
  })
})

// ============================================================================
// createReplyReminderStopHook（需 DB，动态 import 保证模块隔离）
// ============================================================================

describe('createReplyReminderStopHook', () => {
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

    // 动态 import 所有模块，确保 vi.resetModules() 后拿到全新实例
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

  /** 辅助：创建 task + 更新 agent_ids */
  function createTaskWithAgentIds(repoId: string, title: string, agentIds: string[]) {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: repoId, title })
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare('UPDATE tasks SET agent_ids = ? WHERE id = ?')
      .run(JSON.stringify(agentIds), task.id)
    return taskDbModule.getTask(db, task.id)!
  }

  /** 辅助：插入 human comment 事件（id 传 0，由 handleTaskEventSync 自动分配自增 id） */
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

  /** 辅助：插入 agent comment 事件（id 传 0，由 handleTaskEventSync 自动分配自增 id） */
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

  /** 调用 hook 并安全返回 */
  async function callHook(
    taskId: string,
    agentId: string,
    input: Record<string, unknown>,
  ): Promise<{ blocked: boolean; reason: string }> {
    try {
      const hook = replyReminder.createReplyReminderStopHook(taskId, agentId)
      const result = await hook(input, undefined, { signal: new AbortController().signal })
      return {
        blocked: result?.decision === 'block',
        reason: (result?.reason as string) ?? '',
      }
    } catch {
      return { blocked: false, reason: '' }
    }
  }

  // ========================================================================
  // 场景 1: 单 Agent + 有未回复 Boss 评论 → 强提醒 block
  // ========================================================================
  it('单 Agent + 有未回复 Boss 评论 → block + 强提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 的评论')

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 2: 多 Agent + 评论 @ 了当前 agent → 强提醒 block
  // ========================================================================
  it('多 Agent + 评论 @ 了当前 agent → block + 强提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    await addHumanComment(task.id, '请 [@agent-a](mention://agent/agent-a) 处理这个问题')

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 3: 多 Agent + 评论未 @ 当前 agent → 软提醒 block
  // ========================================================================
  it('多 Agent + 评论未 @ 当前 agent → block + 软提醒', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    await addHumanComment(task.id, '请 [@agent-b](mention://agent/agent-b) 处理这个问题')

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('未 @ 你')
  })

  // ========================================================================
  // 场景 4: Agent 已回复 → 放行
  // ========================================================================
  it('Agent 已回复 → 放行', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 的评论')
    await addAgentComment(task.id, 'agent-a', '收到，我来处理')

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(false)
  })

  // ========================================================================
  // 场景 5: Agent 回复后 Boss 又发新评论 → 重新 block
  // ========================================================================
  it('Agent 回复后 Boss 又发新评论 → 重新 block', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 第一条评论')
    await addAgentComment(task.id, 'agent-a', '收到，已处理第一条')
    await addHumanComment(task.id, 'Boss 第二条评论')

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 6: 无待回复评论 → 放行
  // ========================================================================
  it('无待回复评论 → 放行', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    // 不添加任何 comment 事件

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(false)
  })

  // ========================================================================
  // 场景 7: stop_hook_active=true → 放行（防死循环）
  // ========================================================================
  it('stop_hook_active=true → 放行（防死循环优先于业务判断）', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, 'Boss 的评论')
    // Agent 没有回复

    const result = await callHook(
      task.id,
      'agent-a',
      makeStopInput({
        stop_hook_active: true,
      }),
    )
    expect(result.blocked).toBe(false)
  })

  // ========================================================================
  // 场景 8: task 不存在 → 放行（fail-open）
  // ========================================================================
  it('task 不存在 → 放行', async () => {
    const result = await callHook('nonexistent-task', 'agent-a', makeStopInput())
    expect(result.blocked).toBe(false)
  })

  // ========================================================================
  // 场景 9: task_created 带 content → 算作待回复
  // ========================================================================
  it('task_created 带 content → 计入待回复', async () => {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, {
      repo_id: 'repo-1',
      title: '测试任务',
    })
    const sqlite = db.$client as unknown as import('better-sqlite3').default
    sqlite
      .prepare('UPDATE tasks SET agent_ids = ? WHERE id = ?')
      .run(JSON.stringify(['agent-a']), task.id)

    // 插入带 content 的 task_created 事件（id 传 0，由 handleTaskEventSync 自动分配自增 id）
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: Date.now(),
      new_title: '测试任务',
      repo_id: 'repo-1',
      content: '任务描述：需要实现 X 功能',
    })

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
  })

  // ========================================================================
  // 场景 10: Agent 互 @ → 强提醒
  // ========================================================================
  it('Agent 互 @：当前 agent 被 @ → 强提醒 block', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a', 'agent-b'])
    // Agent B 发评论 @ Agent A
    await addAgentComment(
      task.id,
      'agent-b',
      '[@agent-a](mention://agent/agent-a) 请看一下这个方案',
    )

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('beecodeai comment create')
  })

  // ========================================================================
  // 场景 11: 多条待回复 → 正确计数
  // ========================================================================
  it('多条待回复评论 → 提醒包含正确的条数', async () => {
    const task = createTaskWithAgentIds('repo-1', '测试任务', ['agent-a'])
    await addHumanComment(task.id, '第一条评论')
    await addHumanComment(task.id, '第二条评论')
    await addHumanComment(task.id, '第三条评论')

    const result = await callHook(task.id, 'agent-a', makeStopInput())
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('3')
  })
})
