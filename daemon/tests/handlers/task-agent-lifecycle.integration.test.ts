/** Real SQLite lifecycle acceptance: handler → event store → projection → query. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runGuard } from '../../src/services/command-guard-runner'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'

const workerMocks = vi.hoisted(() => ({
  createRuntimeWorkerSession: vi.fn(),
}))

vi.mock('../../src/runtime/worker/runtime-worker-factory', () => ({
  RuntimeWorkerResumeInvalidError: class RuntimeWorkerResumeInvalidError extends Error {
    constructor(
      readonly reason: 'not_found' | 'corrupt' | 'incompatible',
      message: string,
    ) {
      super(message)
      this.name = 'RuntimeWorkerResumeInvalidError'
    }
  },
  createRuntimeWorkerSession: (...args: unknown[]) =>
    workerMocks.createRuntimeWorkerSession(...args),
}))

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('task agent lifecycle (real SQLite integration)', () => {
  let dir: string
  let previousDbPath: string | undefined
  let database: typeof import('../../src/db/database.js')
  let taskDb: typeof import('../../src/db/tasks.js')
  let agents: typeof import('../../src/db/agents.js')
  let modelProviders: typeof import('../../src/db/model-providers.js')
  let repos: typeof import('../../src/db/repos.js')
  let events: typeof import('../../src/handlers/task-event.js')
  let lifecycle: typeof import('../../src/handlers/task-agents.js')
  let comments: typeof import('../../src/handlers/comment.js')
  let taskLifecycle: typeof import('../../src/handlers/task-lifecycle.js')
  let firstPrompt: typeof import('../../src/services/event-first-prompt.js')
  let formatter: typeof import('../../src/services/event-formatter.js')
  let sessionDb: typeof import('../../src/db/sessions.js')
  let registryInstance: typeof import('../../src/session/registry-instance.js')

  beforeEach(async () => {
    vi.resetModules()
    dir = mkdtempSync(join(tmpdir(), 'beecodeai-agent-lifecycle-'))
    previousDbPath = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(dir, 'test.db')
    database = await import('../../src/db/database.js')
    taskDb = await import('../../src/db/tasks.js')
    agents = await import('../../src/db/agents.js')
    modelProviders = await import('../../src/db/model-providers.js')
    repos = await import('../../src/db/repos.js')
    events = await import('../../src/handlers/task-event.js')
    lifecycle = await import('../../src/handlers/task-agents.js')
    comments = await import('../../src/handlers/comment.js')
    taskLifecycle = await import('../../src/handlers/task-lifecycle.js')
    firstPrompt = await import('../../src/services/event-first-prompt.js')
    formatter = await import('../../src/services/event-formatter.js')
    sessionDb = await import('../../src/db/sessions.js')
    registryInstance = await import('../../src/session/registry-instance.js')
  })

  afterEach(() => {
    registryInstance.resetRegistry()
    database.closeDatabase()
    if (previousDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = previousDbPath
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    workerMocks.createRuntimeWorkerSession.mockReset()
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
    expect(formatter.formatTaskEvent(updates[1], 'beta')).toContain(
      'reviewer-from="alpha" reviewer-to="beta"',
    )
    const snapshot = taskDb.getTask(db, task.id)!
    const prompt = firstPrompt.buildFirstPrompt([], 'beta', { task: snapshot })
    expect(prompt).toContain('executor=alpha；reviewer=beta')
    expect(prompt).toContain('你当前担任**：审查者')
  })

  it('assigns each role independently to active or paused members without waking them', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta', 'gamma'])
      agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Instant roles' })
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
        { action: 'assign_agent', agent_id: 'gamma' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'pause_agent', agent_id: 'gamma' }],
      author_id: 'boss',
      author_type: 'human',
    })
    const gammaSessionsBeforeRoleChange = sessionDb
      .listSessions(db, { taskId: task.id })
      .filter((session) => session.agent_id === 'gamma')

    const executorResult = await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'gamma' }],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(executorResult).toMatchObject({
      agent_ids: ['alpha', 'beta'],
      paused_agent_ids: ['gamma'],
      executor_agent_id: 'gamma',
      reviewer_agent_id: 'beta',
    })
    const gammaSessionsAfterRoleChange = sessionDb
      .listSessions(db, { taskId: task.id })
      .filter((session) => session.agent_id === 'gamma')
    expect(gammaSessionsAfterRoleChange).toEqual(gammaSessionsBeforeRoleChange)
    expect(gammaSessionsAfterRoleChange.every((session) => session.ended_at !== null)).toBe(true)
    const executorEvent = events.listTaskEvents(task.id).at(-1)!
    expect(executorEvent).toMatchObject({
      type: 'agents_updated',
      changes: [
        {
          action: 'assign_role',
          role: 'executor',
          from_agent_id: 'alpha',
          to_agent_id: 'gamma',
        },
      ],
    })
    expect(formatter.formatTaskEvent(executorEvent, 'beta')).toContain(
      'executor-from="alpha" executor-to="gamma"',
    )

    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_role', role: 'reviewer', to_agent_id: 'gamma' }],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(taskDb.getTask(db, task.id)).toMatchObject({
      paused_agent_ids: ['gamma'],
      executor_agent_id: 'gamma',
      reviewer_agent_id: 'gamma',
    })

    const eventCountBeforeNoop = events.listTaskEvents(task.id).length
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'gamma' }],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(events.listTaskEvents(task.id)).toHaveLength(eventCountBeforeNoop)
  })

  it('rejects every membership and role mutation while the task is closed', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta', 'gamma'])
      agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Closed guard' })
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
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'pause_agent', agent_id: 'beta' }],
      author_id: 'boss',
      author_type: 'human',
    })
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_closed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
    })
    const snapshotBefore = taskDb.getTask(db, task.id)
    const eventCountBefore = events.listTaskEvents(task.id).length
    const sessionsBefore = sessionDb.listSessions(db, { taskId: task.id })
    registry.close.mockClear()
    registry.registerPlaceholder.mockClear()

    const requests = [
      { action: 'assign_agent', agent_id: 'gamma' },
      { action: 'pause_agent', agent_id: 'alpha' },
      { action: 'resume_agent', agent_id: 'beta' },
      { action: 'remove_agent', agent_id: 'alpha' },
      { action: 'assign_role', role: 'executor', to_agent_id: 'beta' },
    ] as const
    for (const change of requests) {
      await expect(
        lifecycle.handleTaskUpdateAgents(ctx, {
          id: task.id,
          changes: [change],
          author_id: 'boss',
          author_type: 'human',
        }),
      ).rejects.toMatchObject({ code: 'TaskClosed' })
    }

    expect(taskDb.getTask(db, task.id)).toEqual(snapshotBefore)
    expect(events.listTaskEvents(task.id)).toHaveLength(eventCountBefore)
    expect(sessionDb.listSessions(db, { taskId: task.id })).toEqual(sessionsBefore)
    expect(registry.close).not.toHaveBeenCalled()
    expect(registry.registerPlaceholder).not.toHaveBeenCalled()
  })

  it('allows an Agent to assign a task role', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta']) agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Agent role assignment' })
    const ctx = {
      registry: { get: () => undefined, close: vi.fn(), registerPlaceholder: vi.fn() },
      requestId: 'integration',
    } as any
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_agent', agent_id: 'beta' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    await comments.handleCommentCreate(ctx, {
      task_id: task.id,
      author_type: 'human',
      content: '允许执行者调整角色',
      workflow_action: 'enter-privileged',
    })
    const guardResult = await runGuard('git', ['push', 'origin', 'main'], {
      resolvePushTargets: () => ['main'],
      getPrivilegeAuthorization: async () => {
        const current = taskDb.getTask(db, task.id)!
        return {
          taskStatus: current.status,
          privilegedMode: current.privileged_mode,
          agentId: 'alpha',
          activeAgentIds: current.agent_ids,
          executorAgentId: current.executor_agent_id,
        }
      },
      resolveBin: () => '/usr/bin/git',
    })
    expect(guardResult).toMatchObject({ code: 0, stdout: '/usr/bin/git' })

    const result = await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'beta' }],
      author_id: 'alpha',
      author_type: 'agent',
      author_task_id: task.id,
    })

    expect(result).toMatchObject({ executor_agent_id: 'beta', reviewer_agent_id: 'beta' })
    expect(events.listTaskEvents(task.id).at(-1)).toMatchObject({
      type: 'agents_updated',
      author_id: 'alpha',
      author_type: 'agent',
      changes: [
        {
          action: 'assign_role',
          role: 'executor',
          from_agent_id: 'alpha',
          to_agent_id: 'beta',
        },
      ],
    })
  })

  it('rejects duplicate and non-member role assignments atomically', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta', 'gamma'])
      agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Role validation' })
    const ctx = {
      registry: { get: () => undefined, close: vi.fn(), registerPlaceholder: vi.fn() },
      requestId: 'integration',
    } as any
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_agent', agent_id: 'beta' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })
    const snapshotBefore = taskDb.getTask(db, task.id)
    const eventCountBefore = events.listTaskEvents(task.id).length

    await expect(
      lifecycle.handleTaskUpdateAgents(ctx, {
        id: task.id,
        changes: [
          { action: 'assign_role', role: 'executor', to_agent_id: 'alpha' },
          { action: 'assign_role', role: 'executor', to_agent_id: 'beta' },
        ],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'ConflictingAgentChange' })
    await expect(
      lifecycle.handleTaskUpdateAgents(ctx, {
        id: task.id,
        changes: [{ action: 'assign_role', role: 'reviewer', to_agent_id: 'gamma' }],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'RoleTargetNotMember' })
    await expect(
      lifecycle.handleTaskUpdateAgents(ctx, {
        id: task.id,
        add: ['gamma'],
        changes: [{ action: 'assign_agent', agent_id: 'gamma' }],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'MixedAgentUpdateFormat' })

    expect(taskDb.getTask(db, task.id)).toEqual(snapshotBefore)
    expect(events.listTaskEvents(task.id)).toHaveLength(eventCountBefore)
  })

  it('rejects comment mention queries without leaving comment, member, role, or session state', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta']) agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Query rejection' })
    const ctx = {
      registry: { get: () => undefined, close: vi.fn(), registerPlaceholder: vi.fn() },
      requestId: 'integration',
    } as any
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'alpha' }],
      author_id: 'boss',
      author_type: 'human',
    })
    const snapshotBefore = taskDb.getTask(db, task.id)
    const eventsBefore = events.listTaskEvents(task.id)
    const sessionsBefore = sessionDb.listSessions(db, { taskId: task.id })

    await expect(
      comments.handleCommentCreate(ctx, {
        task_id: task.id,
        author_id: 'boss',
        author_type: 'human',
        content: '[@beta](mention://agent/beta?role=reviewer)',
      }),
    ).rejects.toMatchObject({ code: 'MentionQueryNotSupported' })

    expect(taskDb.getTask(db, task.id)).toEqual(snapshotBefore)
    expect(events.listTaskEvents(task.id)).toEqual(eventsBefore)
    expect(sessionDb.listSessions(db, { taskId: task.id })).toEqual(sessionsBefore)
  })

  it('stores a closed-task comment mention without changing or waking agents', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta', 'gamma'])
      agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Closed comment' })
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
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'pause_agent', agent_id: 'beta' }],
      author_id: 'boss',
      author_type: 'human',
    })
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_closed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
    })
    const snapshotBefore = taskDb.getTask(db, task.id)
    const eventCountBefore = events.listTaskEvents(task.id).length
    const sessionsBefore = sessionDb.listSessions(db, { taskId: task.id })
    registry.close.mockClear()
    registry.registerPlaceholder.mockClear()

    const result = await comments.handleCommentCreate(ctx, {
      task_id: task.id,
      author_id: 'boss',
      author_type: 'human',
      content: '[@beta](mention://agent/beta) [@gamma](mention://agent/gamma)',
    })

    expect(result).toMatchObject({ task_id: task.id })
    expect(taskDb.getTask(db, task.id)).toEqual({
      ...snapshotBefore,
      last_event_id: expect.any(Number),
      updated_at: expect.any(Number),
    })
    expect(events.listTaskEvents(task.id)).toHaveLength(eventCountBefore + 1)
    expect(events.listTaskEvents(task.id).at(-1)).toMatchObject({ type: 'comment' })
    expect(sessionDb.listSessions(db, { taskId: task.id })).toEqual(sessionsBefore)
    expect(registry.close).not.toHaveBeenCalled()
    expect(registry.registerPlaceholder).not.toHaveBeenCalled()
  })

  it('creates one replacement session when a comment resumes an abandoned-only agent', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'test' })
    agents.createAgent(db, { id: 'alpha', runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Abandoned recovery' })
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    const ctx = { registry, requestId: 'integration' } as any

    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
      ],
    })
    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now() + 1,
      changes: [
        { action: 'pause_agent', agent_id: 'alpha', from_status: 'active', to_status: 'paused' },
      ],
    })
    sessionDb.createSession(db, {
      id: 'abandoned-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
      runtime_type: 'test',
    })
    sessionDb.abandonSession(db, 'abandoned-alpha')

    await comments.handleCommentCreate(ctx, {
      task_id: task.id,
      author_id: 'boss',
      author_type: 'human',
      content: '[@alpha](mention://agent/alpha) resume',
    })

    await vi.waitFor(() => {
      expect(
        sessionDb
          .listSessions(db, { taskId: task.id, agentId: 'alpha' })
          .filter((session) => session.id !== 'abandoned-alpha'),
      ).toHaveLength(1)
    })
    const replacements = sessionDb
      .listSessions(db, { taskId: task.id, agentId: 'alpha' })
      .filter((session) => session.id !== 'abandoned-alpha')
    expect(replacements).toHaveLength(1)

    const committed = events.listTaskEvents(task.id)
    const prompt = firstPrompt.buildFirstPrompt(committed, 'alpha', {
      task: taskDb.getTask(db, task.id)!,
    })
    expect(prompt).toContain('resume')
    expect(prompt).toContain('agents-updated')
    expect(prompt).toContain('resumed="alpha(你)"')
  })

  it('does not wake an abandoned-only member for a non-waking system comment', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'test' })
    agents.createAgent(db, { id: 'alpha', runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'No wake' })
    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
      ],
    })
    sessionDb.createSession(db, {
      id: 'abandoned-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
    })
    sessionDb.abandonSession(db, 'abandoned-alpha')
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    const coordinator = new (
      await import('../../src/services/task-session-coordinator.js')
    ).TaskSessionCoordinator(registry)
    const comment = events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      created_at: Date.now() + 1,
      content: 'diagnostic only',
    })

    await coordinator.onTaskEventsCommitted([comment], { wakeAgents: false })

    expect(sessionDb.listSessions(db, { taskId: task.id, agentId: 'alpha' })).toHaveLength(1)
  })

  it('delivers a committed batch to an attached queue before lifecycle convergence', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'test' })
    agents.createAgent(db, { id: 'alpha', runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Live delivery' })
    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
      ],
    })
    sessionDb.createSession(db, {
      id: 'active-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
    })
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('active-alpha')
    const queue = registry.attachTurnQueue('active-alpha', [])
    const coordinator = new (
      await import('../../src/services/task-session-coordinator.js')
    ).TaskSessionCoordinator(registry)
    const comment = events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now() + 1,
      content: 'deliver once',
    })

    await coordinator.onTaskEventsCommitted([comment])

    expect(await queue.drainAll()).toEqual([{ kind: 'task-event', event: comment, source: 'live' }])
  })

  it('startup restore closes stale memberships and keeps valid unfinished slots', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'test' })
    agents.createAgent(db, { id: 'alpha', runtime_type: 'test' })
    agents.createAgent(db, { id: 'beta', runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Restore scope' })
    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
      ],
    })
    sessionDb.createSession(db, {
      id: 'valid-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
    })
    sessionDb.createSession(db, {
      id: 'stale-beta',
      task_id: task.id,
      agent_id: 'beta',
      workdir: dir,
    })
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('valid-alpha')
    registry.attachTurnQueue('valid-alpha', [])
    const coordinator = new (
      await import('../../src/services/task-session-coordinator.js')
    ).TaskSessionCoordinator(registry)

    await coordinator.restoreUnfinishedSessions()

    expect(sessionDb.getSession(db, 'valid-alpha')?.ended_at).toBeNull()
    expect(sessionDb.getSession(db, 'stale-beta')?.ended_at).not.toBeNull()
  })

  it('keeps one unfinished slot across concurrent resume comments', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'test' })
    modelProviders.createModelProvider(db, 'test-provider')
    agents.createAgent(db, { id: 'alpha', runtime_type: 'codex', provider_id: 'test-provider' })
    workerMocks.createRuntimeWorkerSession.mockImplementation(
      async (options: { sessionId: string }) => {
        const messageStorePath = join(dir, `${options.sessionId}.sqlite`)
        new SessionMessageWriter(options.sessionId, messageStorePath).close()
        return {
          handle: {
            runtimeSessionId: 'runtime-alpha',
            prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
            interrupt: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
          },
          messageStorePath,
          activate: vi.fn().mockResolvedValue(undefined),
          abort: vi.fn().mockResolvedValue(undefined),
          warnings: [],
        }
      },
    )
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Concurrent comments' })
    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
      ],
    })
    events.handleTaskEventSync({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now() + 1,
      changes: [
        { action: 'pause_agent', agent_id: 'alpha', from_status: 'active', to_status: 'paused' },
      ],
    })
    sessionDb.createSession(db, {
      id: 'abandoned-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
    })
    sessionDb.abandonSession(db, 'abandoned-alpha')
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    const ctx = { registry, requestId: 'integration' } as any

    await Promise.all([
      comments.handleCommentCreate(ctx, {
        task_id: task.id,
        author_id: 'boss',
        author_type: 'human',
        content: '[@alpha](mention://agent/alpha) first',
      }),
      comments.handleCommentCreate(ctx, {
        task_id: task.id,
        author_id: 'boss',
        author_type: 'human',
        content: '[@alpha](mention://agent/alpha) second',
      }),
    ])

    await vi.waitFor(() => {
      expect(
        sessionDb
          .listSessions(db, { taskId: task.id, agentId: 'alpha' })
          .filter((session) => session.ended_at === null),
      ).toHaveLength(1)
    })
  })

  it('enforces one unfinished session per task-agent slot', () => {
    const db = database.getDatabase()
    sessionDb.createSession(db, {
      id: 'active-alpha',
      task_id: 'task',
      agent_id: 'alpha',
      workdir: dir,
    })

    expect(() =>
      sessionDb.createSession(db, {
        id: 'duplicate-alpha',
        task_id: 'task',
        agent_id: 'alpha',
        workdir: dir,
      }),
    ).toThrow()

    sessionDb.closeSession(db, 'active-alpha')
    expect(() =>
      sessionDb.createSession(db, {
        id: 'replacement-alpha',
        task_id: 'task',
        agent_id: 'alpha',
        workdir: dir,
      }),
    ).not.toThrow()
    expect(() => sessionDb.openSession(db, 'active-alpha')).toThrow()
  })

  it('atomically reuses the winner when claiming an occupied task-agent slot', () => {
    const db = database.getDatabase()
    const first = sessionDb.claimUnfinishedSession(db, {
      id: 'winner',
      task_id: 'task',
      agent_id: 'alpha',
      workdir: dir,
    })
    const second = sessionDb.claimUnfinishedSession(db, {
      id: 'loser',
      task_id: 'task',
      agent_id: 'alpha',
      workdir: dir,
    })

    expect(first).toMatchObject({ created: true, session: { id: 'winner' } })
    expect(second).toMatchObject({ created: false, session: { id: 'winner' } })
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

  it('lets an Agent atomically resume a member, hand off both roles, and remove old members', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'test' })
    modelProviders.createModelProvider(db, 'test-provider')
    for (const id of ['alpha', 'beta', 'gamma'])
      agents.createAgent(db, { id, runtime_type: 'codex', provider_id: 'test-provider' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Atomic CLI handoff' })
    const createSession = vi.fn(
      async (options: { agentId: string; runtimeSessionId?: string }) => ({
        sessionId: options.runtimeSessionId ?? `runtime-${options.agentId}`,
        runtimeSessionId: options.runtimeSessionId ?? `runtime-${options.agentId}`,
        prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
        messages: async function* () {
          await new Promise(() => {})
        },
        interrupt: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      }),
    )
    workerMocks.createRuntimeWorkerSession.mockImplementation(
      async (options: { agentId: string; sessionId: string; runtimeSessionId?: string }) => {
        const messageStorePath = join(dir, `${options.sessionId}.sqlite`)
        new SessionMessageWriter(options.sessionId, messageStorePath).close()
        return {
          handle: await createSession(options),
          messageStorePath,
          activate: vi.fn().mockResolvedValue(undefined),
          abort: vi.fn().mockResolvedValue(undefined),
          warnings: [],
        }
      },
    )
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    const ctx = { registry, requestId: 'integration' } as any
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
    await vi.waitFor(() => {
      expect(
        sessionDb
          .listSessions(db, { taskId: task.id })
          .filter(
            (session) =>
              session.ended_at === null &&
              session.runtime_session_id !== null &&
              registry.get(session.id),
          ),
      ).toHaveLength(3)
    })
    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [{ action: 'pause_agent', agent_id: 'gamma' }],
      author_id: 'boss',
      author_type: 'human',
    })
    await comments.handleCommentCreate(ctx, {
      task_id: task.id,
      author_type: 'human',
      content: '允许执行者完成原子交接',
      workflow_action: 'enter-privileged',
    })
    const pausedGammaSession = sessionDb.listSessions(db, {
      taskId: task.id,
      agentId: 'gamma',
    })[0]
    expect(pausedGammaSession.ended_at).not.toBeNull()
    expect(pausedGammaSession.runtime_session_id).toBe('runtime-gamma')
    const eventCountBefore = events.listTaskEvents(task.id).length

    const result = await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'resume_agent', agent_id: 'gamma' },
        { action: 'assign_role', role: 'executor', to_agent_id: 'gamma' },
        { action: 'assign_role', role: 'reviewer', to_agent_id: 'gamma' },
        { action: 'remove_agent', agent_id: 'alpha' },
        { action: 'remove_agent', agent_id: 'beta' },
      ],
      author_id: 'alpha',
      author_type: 'agent',
      author_task_id: task.id,
    })

    expect(result).toMatchObject({
      agent_ids: ['gamma'],
      paused_agent_ids: [],
      executor_agent_id: 'gamma',
      reviewer_agent_id: 'gamma',
    })
    const resumedGammaSessions = sessionDb
      .listSessions(db, { taskId: task.id, agentId: 'gamma' })
      .filter((session) => session.ended_at === null)
    expect(resumedGammaSessions).toHaveLength(1)
    expect(resumedGammaSessions[0].id).toBe(pausedGammaSession.id)
    expect(registry.get(pausedGammaSession.id)).toBeDefined()
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'gamma',
        runtimeSessionId: 'runtime-gamma',
      }),
    )
    const eventsAfterHandoff = events.listTaskEvents(task.id)
    expect(
      eventsAfterHandoff.slice(eventCountBefore).filter((event) => event.type === 'agents_updated'),
    ).toHaveLength(1)
    expect(eventsAfterHandoff.findLast((event) => event.type === 'agents_updated')).toMatchObject({
      type: 'agents_updated',
      author_id: 'alpha',
      author_type: 'agent',
      author_task_id: task.id,
      changes: [
        { action: 'resume_agent', agent_id: 'gamma' },
        { action: 'assign_role', role: 'executor', from_agent_id: 'alpha', to_agent_id: 'gamma' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: 'beta', to_agent_id: 'gamma' },
        { action: 'remove_agent', agent_id: 'alpha' },
        { action: 'remove_agent', agent_id: 'beta' },
      ],
    })
  })

  it('does not enqueue a handoff event to the removed agent session', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta']) agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Delivery boundary' })
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_agent', agent_id: 'beta' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'beta' },
      ],
    })

    sessionDb.createSession(db, {
      id: 'session-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
      runtime_type: 'test',
    })
    sessionDb.createSession(db, {
      id: 'session-beta',
      task_id: task.id,
      agent_id: 'beta',
      workdir: dir,
      runtime_type: 'test',
    })
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })
    for (const sessionId of ['session-alpha', 'session-beta']) {
      registry.registerPlaceholder(sessionId)
      registry.attachTurnQueue(sessionId, [])
    }
    const enqueue = vi.spyOn(registry, 'enqueue')

    await lifecycle.handleTaskUpdateAgents({ registry, requestId: 'integration' } as any, {
      id: task.id,
      changes: [
        { action: 'assign_role', role: 'executor', to_agent_id: 'beta' },
        { action: 'remove_agent', agent_id: 'alpha' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(enqueue).not.toHaveBeenCalledWith('session-alpha', expect.anything())
    expect(enqueue).toHaveBeenCalledWith(
      'session-beta',
      expect.objectContaining({
        type: 'agents_updated',
      }),
    )
  })

  it('keeps the handoff fact and does not wake the Agent with a technical close error', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    for (const id of ['alpha', 'beta']) agents.createAgent(db, { id, runtime_type: 'test' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Close failure' })
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_agent', agent_id: 'beta' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'beta' },
      ],
    })
    sessionDb.createSession(db, {
      id: 'session-alpha',
      task_id: task.id,
      agent_id: 'alpha',
      workdir: dir,
      runtime_type: 'test',
    })
    sessionDb.createSession(db, {
      id: 'session-beta',
      task_id: task.id,
      agent_id: 'beta',
      workdir: dir,
      runtime_type: 'test',
    })
    const close = vi.fn(async (sessionId: string) => {
      if (sessionId === 'session-alpha') throw new Error('close exploded')
    })
    const ctx = {
      registry: { get: () => ({ status: 'idle' }), close, registerPlaceholder: vi.fn() },
      requestId: 'integration',
    } as any

    await lifecycle.handleTaskUpdateAgents(ctx, {
      id: task.id,
      changes: [
        { action: 'assign_role', role: 'executor', to_agent_id: 'beta' },
        { action: 'remove_agent', agent_id: 'alpha' },
      ],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(taskDb.getTask(db, task.id)).toMatchObject({
      agent_ids: ['beta'],
      executor_agent_id: 'beta',
      reviewer_agent_id: 'beta',
    })
    expect(sessionDb.getSession(db, 'session-alpha')?.ended_at).not.toBeNull()
    expect(
      events
        .listTaskEvents(task.id)
        .filter((event) => event.type === 'comment' && event.author_type === 'system'),
    ).toEqual([])
  })

  it('keeps assignment roles and records startup failure through the real session path', async () => {
    const db = database.getDatabase()
    repos.createRepo(db, { id: 'repo', repo_type: 'local_path', local_path: dir })
    modelProviders.createModelProvider(db, 'test-provider')
    agents.createAgent(db, { id: 'alpha', runtime_type: 'codex', provider_id: 'test-provider' })
    const task = taskDb.createTask(db, { repo_id: 'repo', title: 'Start failure' })
    workerMocks.createRuntimeWorkerSession.mockRejectedValue(new Error('runtime spawn exploded'))
    const registry = registryInstance.initRegistry({ idleTimeoutMs: 0 })

    await lifecycle.handleTaskUpdateAgents({ registry, requestId: 'integration' } as any, {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'alpha' }],
      author_id: 'boss',
      author_type: 'human',
    })

    await vi.waitFor(() => {
      expect(
        events
          .listTaskEvents(task.id)
          .some(
            (event) =>
              event.type === 'comment' &&
              event.author_type === 'system' &&
              event.content.includes('runtime spawn exploded'),
          ),
      ).toBe(true)
    })
    expect(taskDb.getTask(db, task.id)).toMatchObject({
      agent_ids: ['alpha'],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'alpha',
    })
    expect(sessionDb.listSessions(db, { taskId: task.id })[0]).toMatchObject({
      agent_id: 'alpha',
      ended_reason: 'failed',
    })

    workerMocks.createRuntimeWorkerSession.mockImplementation(
      async (options: { sessionId: string }) => {
        const messageStorePath = join(dir, `${options.sessionId}.sqlite`)
        new SessionMessageWriter(options.sessionId, messageStorePath).close()
        return {
          handle: {
            runtimeSessionId: 'runtime-alpha',
            prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
            interrupt: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
          },
          messageStorePath,
          activate: vi.fn().mockResolvedValue(undefined),
          abort: vi.fn().mockResolvedValue(undefined),
          warnings: [],
        }
      },
    )
    const eventCountBeforeRetry = events.listTaskEvents(task.id).length

    await lifecycle.handleTaskUpdateAgents({ registry, requestId: 'integration' } as any, {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'alpha' }],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(events.listTaskEvents(task.id)).toHaveLength(eventCountBeforeRetry)
    expect(sessionDb.listSessions(db, { taskId: task.id })[0]?.ended_at).toBeNull()
    expect(registry.get(sessionDb.listSessions(db, { taskId: task.id })[0].id)).toBeDefined()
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
    await comments.handleCommentCreate(ctx, {
      task_id: task.id,
      author_type: 'human',
      content: '处理特殊 Git 状态',
      workflow_action: 'enter-privileged',
    })
    expect(taskDb.getTask(db, task.id)?.privileged_mode).toBe(true)
    await events.handleTaskEvent({
      id: 0,
      task_id: task.id,
      type: 'task_closed',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
    })
    expect(taskDb.getTask(db, task.id)?.privileged_mode).toBe(false)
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
      privileged_mode: false,
    })
    expect(events.listTaskEvents(task.id)).toHaveLength(historyCount + 2)
    expect(registry.close).toHaveBeenCalledTimes(2)
  })
})
