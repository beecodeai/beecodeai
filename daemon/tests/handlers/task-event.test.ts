/**
 * handlers/task-event.ts 集成测试
 *
 * 验证 task_created 事件在事件源表里正确持久化 new_title 字段（复用 newTitle 列），
 * 以及 listTaskEvents 能从 tasks 表查 repo_id 回填到事件对象。
 *
 * 用真实 SQLite 数据库（不用 mock），覆盖完整的持久化 → 读取链路。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('task-event 字段还原（集成测试，真实 SQLite）', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let taskEventModule: typeof import('../../src/handlers/task-event.js')
  let taskDbModule: typeof import('../../src/db/tasks.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-evt-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
    dbModule = await import('../../src/db/database.js')
    taskEventModule = await import('../../src/handlers/task-event.js')
    taskDbModule = await import('../../src/db/tasks.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('task_created 事件持久化 new_title，读出来时还原', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '初始标题',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      new_title: '初始标题',
      repo_id: 'myrepo',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const created = events[0]
    expect(created.type).toBe('task_created')
    expect((created as { new_title: string }).new_title).toBe('初始标题')
    expect((created as { repo_id: string }).repo_id).toBe('myrepo')
  })

  it('task_created 事件 repo_id 从 tasks 表查回填（事件本身不持久化 repo_id 列）', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'special-repo',
      title: 'T',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      new_title: 'T',
      repo_id: 'special-repo',
    })

    // 改 task 的 repo_id（raw SQL），验证事件读出来时是从 tasks 表实时查的
    const sqlite = (db as unknown as { $client: { exec: (sql: string) => void } }).$client
    sqlite.exec(`UPDATE tasks SET repo_id = 'changed-repo' WHERE id = '${task.id}'`)

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events[0].type).toBe('task_created')
    expect((events[0] as { repo_id: string }).repo_id).toBe('changed-repo')
  })

  it('title_changed 事件和 task_created 共用 newTitle 列', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '旧标题',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: 1000,
      new_title: '旧标题',
      repo_id: 'myrepo',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'title_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: 2000,
      old_title: '旧标题',
      new_title: '新标题',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(2)
    expect(events[0].type).toBe('task_created')
    expect((events[0] as { new_title: string }).new_title).toBe('旧标题')
    expect(events[1].type).toBe('title_changed')
    const titleChanged = events[1] as { old_title: string; new_title: string }
    expect(titleChanged.old_title).toBe('旧标题')
    expect(titleChanged.new_title).toBe('新标题')
  })

  it('applyEventToTask 投影 task_created 时用 new_title 写 tasks 表', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: 'placeholder',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      new_title: '真实标题',
      repo_id: 'myrepo',
    })

    const updated = taskDbModule.getTask(db, task.id)
    expect(updated?.title).toBe('真实标题')
    expect(updated?.repo_id).toBe('myrepo')
  })

  it('task_created 事件持久化 content 字段（description 嵌入）', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '新任务',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      new_title: '新任务',
      repo_id: 'myrepo',
      content: '这是任务描述',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const created = events[0]
    expect(created.type).toBe('task_created')
    expect((created as { content?: string }).content).toBe('这是任务描述')
  })

  it('stage_changed 事件持久化 content 字段（auto_comment 嵌入）', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '测试任务',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      old_stage: null,
      new_stage: 'review',
      content: '任务已进入 review 阶段',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const stageEvent = events[0]
    expect(stageEvent.type).toBe('stage_changed')
    expect((stageEvent as { content?: string }).content).toBe('任务已进入 review 阶段')
    expect((stageEvent as { old_stage: string | null }).old_stage).toBeNull()
    expect((stageEvent as { new_stage: string | null }).new_stage).toBe('review')
  })

  it('stage_changed 事件无 content 时返回 undefined', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '测试任务',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      old_stage: null,
      new_stage: 'in-progress',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const stageEvent = events[0]
    expect(stageEvent.type).toBe('stage_changed')
    expect((stageEvent as { content?: string }).content).toBeUndefined()
  })

  it('stage_changed 事件持久化 add_agents 字段', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '测试任务',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      old_stage: null,
      new_stage: 'deploy',
      add_agents: ['deploy-agent', 'monitor-agent'],
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const stageEvent = events[0]
    expect(stageEvent.type).toBe('stage_changed')
    expect((stageEvent as { add_agents?: string[] }).add_agents).toEqual([
      'deploy-agent',
      'monitor-agent',
    ])
  })

  it('stage_changed 事件 add_agents 投影到 tasks 表', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '测试任务',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      old_stage: null,
      new_stage: 'deploy',
      add_agents: ['deploy-agent', 'monitor-agent'],
    })

    const updated = taskDbModule.getTask(db, task.id)
    expect(updated?.agent_ids).toContain('deploy-agent')
    expect(updated?.agent_ids).toContain('monitor-agent')
  })

  it('stage_changed 事件 add_agents + content 同时持久化', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '测试任务',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      old_stage: null,
      new_stage: 'qa',
      content: '进入 QA 阶段',
      add_agents: ['qa-agent'],
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const stageEvent = events[0]
    expect(stageEvent.type).toBe('stage_changed')
    expect((stageEvent as { content?: string }).content).toBe('进入 QA 阶段')
    expect((stageEvent as { add_agents?: string[] }).add_agents).toEqual(['qa-agent'])
  })
})

describe('listCommentEvents 查询扩展（集成测试，真实 SQLite）', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let taskEventModule: typeof import('../../src/handlers/task-event.js')
  let taskDbModule: typeof import('../../src/db/tasks.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-cmt-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
    dbModule = await import('../../src/db/database.js')
    taskEventModule = await import('../../src/handlers/task-event.js')
    taskDbModule = await import('../../src/db/tasks.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function setupTask() {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: 'test-repo', title: 'Test' })
    return { db, task }
  }

  it('只返回 comment + stage_changed(有 content) + task_created(有 content)', async () => {
    const { db, task } = setupTask()

    // 写入 5 种事件
    const now = Date.now()
    const events = [
      {
        id: 0,
        task_id: task.id,
        type: 'task_created' as const,
        author_id: 'boss',
        author_type: 'human' as const,
        created_at: now,
        new_title: 'Test',
        repo_id: 'test-repo',
        content: '任务描述',
      },
      {
        id: 0,
        task_id: task.id,
        type: 'comment' as const,
        author_id: 'boss',
        author_type: 'human' as const,
        created_at: now + 1,
        content: '普通评论',
      },
      {
        id: 0,
        task_id: task.id,
        type: 'stage_changed' as const,
        author_id: 'boss',
        author_type: 'human' as const,
        created_at: now + 2,
        old_stage: null,
        new_stage: 'developing',
        content: '开始开发',
      },
      {
        id: 0,
        task_id: task.id,
        type: 'stage_changed' as const,
        author_id: 'agent-a',
        author_type: 'agent' as const,
        author_task_id: task.id,
        created_at: now + 3,
        old_stage: 'developing',
        new_stage: 'reviewing',
      },
      {
        id: 0,
        task_id: task.id,
        type: 'title_changed' as const,
        author_id: 'boss',
        author_type: 'human' as const,
        created_at: now + 4,
        old_title: 'Old',
        new_title: 'New',
      },
    ]
    for (const ev of events) {
      await taskEventModule.handleTaskEvent(ev)
    }

    const comments = taskEventModule.listCommentEvents(db, task.id)
    // 应该返回 3 条：task_created(有 content) + comment + stage_changed(有 content)
    // stage_changed 无 content 和 title_changed 不在结果中
    expect(comments).toHaveLength(3)
    expect(comments[0].content).toBe('任务描述')
    expect(comments[1].content).toBe('普通评论')
    expect(comments[2].content).toBe('开始开发')
  })

  it('stage_changed 无 content 不返回', async () => {
    const { db, task } = setupTask()

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      old_stage: null,
      new_stage: 'done',
      // 无 content
    })

    const comments = taskEventModule.listCommentEvents(db, task.id)
    expect(comments).toHaveLength(0)
  })

  it('task_created 无 description 不返回', async () => {
    const { db, task } = setupTask()

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      new_title: 'Test',
      repo_id: 'test-repo',
      // 无 content
    })

    const comments = taskEventModule.listCommentEvents(db, task.id)
    expect(comments).toHaveLength(0)
  })

  it('按 created_at 升序排列', async () => {
    const { db, task } = setupTask()

    const base = Date.now()
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: base + 2000,
      content: 'C',
    })
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: base,
      content: 'A',
    })
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: base + 1000,
      content: 'B',
    })

    const comments = taskEventModule.listCommentEvents(db, task.id)
    expect(comments).toHaveLength(3)
    expect(comments[0].content).toBe('A')
    expect(comments[1].content).toBe('B')
    expect(comments[2].content).toBe('C')
  })
})

describe('handleTaskEventSync author_task_id 校验', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let taskEventModule: typeof import('../../src/handlers/task-event.js')
  let taskDbModule: typeof import('../../src/db/tasks.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-throw-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
    dbModule = await import('../../src/db/database.js')
    taskEventModule = await import('../../src/handlers/task-event.js')
    taskDbModule = await import('../../src/db/tasks.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('agent 事件无 author_task_id → throw', () => {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: 'r', title: 'T' })

    expect(() =>
      taskEventModule.handleTaskEventSync({
        id: 0,
        task_id: task.id,
        type: 'comment',
        author_id: 'agent-a',
        author_type: 'agent',
        created_at: Date.now(),
        content: 'test',
      }),
    ).toThrow('author_task_id is required for agent events')
  })

  it('agent 事件有 author_task_id → 正常写入', () => {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: 'r', title: 'T' })

    expect(() =>
      taskEventModule.handleTaskEventSync({
        id: 0,
        task_id: task.id,
        type: 'comment',
        author_id: 'agent-a',
        author_type: 'agent',
        author_task_id: task.id,
        created_at: Date.now(),
        content: 'test',
      }),
    ).not.toThrow()
  })

  it('human 事件无 author_task_id → 不报错', () => {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: 'r', title: 'T' })

    expect(() =>
      taskEventModule.handleTaskEventSync({
        id: 0,
        task_id: task.id,
        type: 'comment',
        author_id: null,
        author_type: 'human',
        created_at: Date.now(),
        content: 'test',
      }),
    ).not.toThrow()
  })
})
