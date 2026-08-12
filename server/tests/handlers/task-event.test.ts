/**
 * handlers/task-event.ts 集成测试
 *
 * 验证 task_created 事件在事件源表里正确持久化 title 字段（复用 newTitle 列），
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

  it('task_created 事件持久化 title，读出来时还原', async () => {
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
      title: '初始标题',
      repo_id: 'myrepo',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const created = events[0]
    expect(created.type).toBe('task_created')
    expect((created as { title: string }).title).toBe('初始标题')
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
      title: 'T',
      repo_id: 'special-repo',
    })

    // 改 task 的 repo_id（raw SQL），验证事件读出来时是从 tasks 表实时查的
    const sqlite = (db as unknown as { $client: { exec: (sql: string) => void } }).$client
    sqlite.exec(`UPDATE tasks SET repo_id = 'changed-repo' WHERE id = '${task.id}'`)

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events[0].type).toBe('task_created')
    expect((events[0] as { repo_id: string }).repo_id).toBe('changed-repo')
  })

  it('task_created 事件 title 字段映射到 newTitle 列', async () => {
    const db = dbModule.getDatabase()

    const task = taskDbModule.createTask(db, {
      repo_id: 'myrepo',
      title: '测试标题',
    })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_created',
      author_id: 'boss',
      author_type: 'human',
      created_at: 1000,
      title: '测试标题',
      repo_id: 'myrepo',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('task_created')
    expect((events[0] as { title: string }).title).toBe('测试标题')
  })

  it('workflow_action 原子持久化动作、评论和 workflow_stage 投影', async () => {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: 'myrepo', title: 'Workflow' })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'workflow_action',
      workflow_action: 'propose',
      author_id: 'reviewer',
      author_type: 'agent',
      author_task_id: task.id,
      created_at: 2000,
      old_stage: 'discussing',
      new_stage: 'proposed',
      content: '最终方案',
    })

    expect(taskDbModule.getTask(db, task.id)?.workflow_stage).toBe('proposed')
    expect(taskEventModule.listTaskEvents(task.id)).toContainEqual(
      expect.objectContaining({
        type: 'workflow_action',
        workflow_action: 'propose',
        old_stage: 'discussing',
        new_stage: 'proposed',
        content: '最终方案',
      }),
    )
    expect(taskEventModule.listCommentEvents(db, task.id)).toContainEqual(
      expect.objectContaining({ content: '最终方案' }),
    )
  })

  it('workflow_action 原样持久化并读取空评论内容', async () => {
    const db = dbModule.getDatabase()
    const task = taskDbModule.createTask(db, { repo_id: 'myrepo', title: 'Empty workflow' })

    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'workflow_action',
      workflow_action: 'approve-proposal',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: 2100,
      old_stage: 'proposed',
      new_stage: 'developing',
      content: '',
    })

    expect(taskEventModule.listTaskEvents(task.id)).toContainEqual(
      expect.objectContaining({
        type: 'workflow_action',
        workflow_action: 'approve-proposal',
        content: '',
      }),
    )
    expect(taskEventModule.listCommentEvents(db, task.id)).toContainEqual(
      expect.objectContaining({ content: '' }),
    )
  })

  it('applyEventToTask 投影 task_created 时用 title 写 tasks 表', async () => {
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
      title: '真实标题',
      repo_id: 'myrepo',
    })

    const updated = taskDbModule.getTask(db, task.id)
    expect(updated?.title).toBe('真实标题')
    expect(updated?.repo_id).toBe('myrepo')
  })

  it('task_created 事件不持久化 content（描述是任务状态，从 DB 读）', async () => {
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
      title: '新任务',
      repo_id: 'myrepo',
    })

    const events = taskEventModule.listTaskEvents(task.id)
    expect(events).toHaveLength(1)
    const created = events[0]
    expect(created.type).toBe('task_created')
    expect((created as { content?: string }).content).toBeUndefined()
  })

  it('历史 stage_changed 的 content 作为普通 comment 返回', async () => {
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
    expect(events[0]).toMatchObject({
      type: 'comment',
      content: '任务已进入 review 阶段',
    })
    expect(events[0]).not.toHaveProperty('old_stage')
    expect(events[0]).not.toHaveProperty('new_stage')
  })

  it('历史 stage_changed 无 content 时不进入事件列表', async () => {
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
    expect(events).toHaveLength(0)
  })

  it('历史 stage_changed 仅有 add_agents 时不进入事件列表', async () => {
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
    expect(events).toHaveLength(0)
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

  it('历史 stage_changed 的 add_agents 继续投影，content 作为普通 comment 返回', async () => {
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
    expect(events[0]).toMatchObject({ type: 'comment', content: '进入 QA 阶段' })
    expect(taskDbModule.getTask(db, task.id)?.agent_ids).toContain('qa-agent')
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

  it('只返回 comment + stage_changed(有 content)，不含 task_created', async () => {
    const { db, task } = setupTask()

    // 写入事件（task_created 不含 content——描述是任务状态从 DB 读）
    const now = Date.now()
    const events = [
      {
        id: 0,
        task_id: task.id,
        type: 'task_created' as const,
        author_id: 'boss',
        author_type: 'human' as const,
        created_at: now,
        title: 'Test',
        repo_id: 'test-repo',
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
        author_task_id: 'test-task-1',
        created_at: now + 3,
        old_stage: 'developing',
        new_stage: 'reviewing',
      },
    ]
    for (const ev of events) {
      await taskEventModule.handleTaskEvent(ev)
    }

    const comments = taskEventModule.listCommentEvents(db, task.id)
    // 返回 2 条：comment + stage_changed(有 content)；task_created 不再纳入
    expect(comments).toHaveLength(2)
    expect(comments[0].content).toBe('普通评论')
    expect(comments[1].content).toBe('开始开发')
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

  it('preserves system author_type for daemon-authored audit comments', async () => {
    const { db, task } = setupTask()
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: Date.now() - 1,
      old_stage: null,
      new_stage: 'reviewing',
    })
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: Date.now(),
      content: 'PR merge audit',
    })

    expect(taskEventModule.listCommentEvents(db, task.id)).toMatchObject([
      { author_type: 'system', content: 'PR merge audit' },
    ])
    expect(taskDbModule.getTask(db, task.id)).not.toHaveProperty('stage')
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
      title: 'Test',
      repo_id: 'test-repo',
      // 无 content
    })

    const comments = taskEventModule.listCommentEvents(db, task.id)
    expect(comments).toHaveLength(0)
  })

  it('按 id 升序排列', async () => {
    const { db, task } = setupTask()

    const base = Date.now()
    // 按时间顺序插入，id 自增确保 id 与 created_at 同序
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
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: base + 2000,
      content: 'C',
    })

    const comments = taskEventModule.listCommentEvents(db, task.id)
    expect(comments).toHaveLength(3)
    expect(comments[0].content).toBe('A')
    expect(comments[1].content).toBe('B')
    expect(comments[2].content).toBe('C')
  })

  it('afterId 过滤：只返回 afterId 之后的评论（保留 comment + 带 content 的 stage_changed 过滤）', async () => {
    const { db, task } = setupTask()

    const base = Date.now()
    // 插入 comment A → stage_changed(with content) B → comment C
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
      type: 'stage_changed',
      author_id: 'boss',
      author_type: 'human',
      created_at: base + 1000,
      old_stage: null,
      new_stage: 'developing',
      content: 'B-stage',
    })
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: base + 2000,
      content: 'C',
    })
    // 插入一条 stage_changed 无 content（不应在增量结果中出现）
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'stage_changed',
      author_id: 'agent-a',
      author_type: 'agent',
      author_task_id: 'test-task-1',
      created_at: base + 3000,
      old_stage: 'developing',
      new_stage: 'reviewing',
    })
    // 插入跨 task 的干扰事件
    const otherTask = taskDbModule.createTask(db, { repo_id: 'test-repo', title: 'Other' })
    await taskEventModule.handleTaskEvent({
      id: 0,
      task_id: otherTask.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: base,
      content: 'other-task-comment',
    })

    // 全量查：应该返回 3 条（A comment, B stage_changed with content, C comment）
    const allComments = taskEventModule.listCommentEvents(db, task.id)
    expect(allComments).toHaveLength(3)
    const idA = allComments[0].id

    // afterId 过滤：after A → 只返回 B 和 C
    const afterA = taskEventModule.listCommentEvents(db, task.id, idA)
    expect(afterA).toHaveLength(2)
    expect(afterA[0].content).toBe('B-stage')
    expect(afterA[1].content).toBe('C')

    // afterId 过滤：after B → 只返回 C
    const idB = allComments[1].id
    const afterB = taskEventModule.listCommentEvents(db, task.id, idB)
    expect(afterB).toHaveLength(1)
    expect(afterB[0].content).toBe('C')

    // afterId 过滤：after C → 空数组
    const idC = allComments[2].id
    const afterC = taskEventModule.listCommentEvents(db, task.id, idC)
    expect(afterC).toHaveLength(0)

    // afterId=0 → 返回全部（与不传 afterId 等价）
    const after0 = taskEventModule.listCommentEvents(db, task.id, 0)
    expect(after0).toHaveLength(3)
  })
})
