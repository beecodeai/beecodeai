/** Real SQLite lifecycle acceptance: handler → event store → projection → query. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('task agent lifecycle (real SQLite integration)', () => {
  let dir: string
  let previousDbPath: string | undefined
  let database: typeof import('../../src/db/database.js')
  let taskDb: typeof import('../../src/db/tasks.js')
  let agents: typeof import('../../src/db/agents.js')
  let repos: typeof import('../../src/db/repos.js')
  let events: typeof import('../../src/handlers/task-event.js')
  let lifecycle: typeof import('../../src/handlers/task-agents.js')
  let taskLifecycle: typeof import('../../src/handlers/task-lifecycle.js')
  let firstPrompt: typeof import('../../src/services/event-first-prompt.js')

  beforeEach(async () => {
    vi.resetModules()
    dir = mkdtempSync(join(tmpdir(), 'beecodeai-agent-lifecycle-'))
    previousDbPath = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(dir, 'test.db')
    database = await import('../../src/db/database.js')
    taskDb = await import('../../src/db/tasks.js')
    agents = await import('../../src/db/agents.js')
    repos = await import('../../src/db/repos.js')
    events = await import('../../src/handlers/task-event.js')
    lifecycle = await import('../../src/handlers/task-agents.js')
    taskLifecycle = await import('../../src/handlers/task-lifecycle.js')
    firstPrompt = await import('../../src/services/event-first-prompt.js')
  })

  afterEach(() => {
    database.closeDatabase()
    if (previousDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = previousDbPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('0 → 1 → 2 members persists roles and replayable canonical changes', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    agents.createAgent(db, { id: 'alpha', runtime_type: 'test' })
    agents.createAgent(db, { id: 'beta', runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Lifecycle' })
    const registry = {
      get: () => undefined,
      close: vi.fn().mockResolvedValue(undefined),
      registerPlaceholder: vi.fn(),
    }
    const ctx = { registry, requestId: 'integration' } as any

    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'alpha' }],
      author_id: 'boss',
      author_type: 'human',
    })
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'beta' }],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(taskDb.getTask(db, task.id)).toMatchObject({
      agent_ids: ['alpha', 'beta'],
      paused_agent_ids: [],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'beta',
    })
    const updates = events
      .listTaskEvents(task.id)
      .filter((event) => event.type === 'agents_updated')
    expect(updates).toHaveLength(2)
    expect((updates[0] as any).changes).toEqual([
      { action: 'assign_agent', agent_id: 'alpha' },
      { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
      { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
    ])
    expect((updates[1] as any).changes).toContainEqual({
      action: 'assign_role',
      role: 'reviewer',
      from_agent_id: 'alpha',
      to_agent_id: 'beta',
    })
    const snapshot = taskDb.getTask(db, task.id)!
    const prompt = firstPrompt.buildFirstPrompt([], 'beta', { task: snapshot })
    expect(prompt).toContain('executor=alpha；reviewer=beta')
    expect(prompt).toContain('你当前担任**：审查者')
  })

  it('hands off before removal atomically and retries without a second event', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta', 'gamma'])
      agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Handoff' })
    const ctx = {
      registry: { get: () => undefined, close: vi.fn(), registerPlaceholder: vi.fn() },
      requestId: 'integration',
    } as any
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_agent', agent_id: 'beta' },
        { action: 'assign_agent', agent_id: 'gamma' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_role', role: 'executor', to_agent_id: 'gamma' },
        { action: 'assign_role', role: 'reviewer', to_agent_id: 'beta' },
        { action: 'remove_agent', agent_id: 'alpha' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(taskDb.getTask(db, task.id)).toMatchObject({
      agent_ids: ['beta', 'gamma'],
      executor_agent_id: 'gamma',
      reviewer_agent_id: 'beta',
    })
    const beforeRetry = events.listTaskEvents(task.id).length
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_role', role: 'executor', to_agent_id: 'gamma' },
        { action: 'assign_role', role: 'reviewer', to_agent_id: 'beta' },
        { action: 'remove_agent', agent_id: 'alpha' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(events.listTaskEvents(task.id)).toHaveLength(beforeRetry)
  })

  it('reopen preserves roles and history while pausing every active member without opening sessions', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta']) agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Reopen' })
    const registry = {
      get: () => undefined,
      close: vi.fn().mockResolvedValue(undefined),
      registerPlaceholder: vi.fn(),
    }
    const ctx = { registry, requestId: 'integration' } as any
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_agent', agent_id: 'beta' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      content: 'history',
    })
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_closed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
    })
    const historyCount = events.listTaskEvents(task.id).length
    await taskLifecycle.handleTaskReopen(ctx, {
      id: task.id,
      author_id: 'boss',
      author_type: 'human',
    })
    expect(taskDb.getTask(db, task.id)).toMatchObject({
      status: 'open',
      agent_ids: [],
      paused_agent_ids: ['alpha', 'beta'],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'beta',
    })
    expect(events.listTaskEvents(task.id)).toHaveLength(historyCount + 2)
    expect(registry.close).toHaveBeenCalledTimes(2)
  })
})
