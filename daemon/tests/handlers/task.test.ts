/**
 * handlers/task.ts 单元测试 — list/get/create/update/close/reopen + label/agent 操作
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

const sessionCoordinator = vi.hoisted(() => ({
  onTaskEventsCommitted: vi.fn().mockResolvedValue(undefined),
  reconcileTaskMembership: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/db/tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/tasks.js')>()
  return {
    ...actual,
    listTasks: vi.fn(),
    getTask: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
  }
})

vi.mock('../../src/db/repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/repos.js')>()
  return {
    ...actual,
    getRepo: vi.fn(),
  }
})

vi.mock('../../src/db/stages.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/stages.js')>()
  return {
    ...actual,
    getStage: vi.fn(),
  }
})

vi.mock('../../src/db/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/agents.js')>()
  return {
    ...actual,
    getAgent: vi.fn((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      description: '',
      runtime_type: 'claude',
      order: null,
      created_at: 0,
      updated_at: 0,
    })),
    listAgentsByIds: vi.fn((_db, ids: string[]) => {
      const agentMock = vi.mocked(getAgent)
      return ids
        .map((id) => agentMock(_db, id))
        .filter((a): a is NonNullable<typeof a> => a != null)
    }),
  }
})

vi.mock('../../src/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    listSessions: vi.fn(() => []),
    listUnfinishedSessions: vi.fn(() => []),
    closeSession: vi.fn(),
    closeSessionIfNull: vi.fn(),
    createSession: vi.fn((_, data) => ({
      id: data.id,
      task_id: data.task_id,
      agent_id: data.agent_id,
      workdir: data.workdir,
      last_consumed_event_id: 0,
      created_at: Date.now(),
      ended_at: null,
    })),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({
    transaction: vi.fn((cb: (tx: unknown) => void) => cb({})),
  })),
}))

vi.mock('../../src/handlers/task-event.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/handlers/task-event.js')>()
  const handle = vi.fn().mockResolvedValue(undefined)
  return {
    ...actual,
    handleTaskEvent: handle,
    handleTaskEventSync: vi.fn((event) => {
      handle(event)
      return { ...event, id: 1 }
    }),
    listTaskEvents: vi.fn(() => []),
  }
})

vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastTaskCreated: vi.fn(),
  broadcastTaskUpdated: vi.fn(),
  broadcastSessionUpdated: vi.fn(),
  broadcastSessionCreated: vi.fn(),
  broadcastTaskEvent: vi.fn(),
}))

vi.mock('../../src/services/session-status.js', () => ({
  toSessionRowOut: vi.fn((_registry, dbSession) => ({
    id: dbSession.id,
    task_id: dbSession.task_id,
    agent_id: dbSession.agent_id,
    workdir: dbSession.workdir,
    status: dbSession.ended_at !== null ? 'ended' : 'failed',
    created_at: dbSession.created_at,
    ended_at: dbSession.ended_at,
  })),
}))

vi.mock('../../src/services/task-session-coordinator.js', () => ({
  getTaskSessionCoordinator: vi.fn(() => sessionCoordinator),
  coordinateCommittedTaskEvents: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/services/recurring-task.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/recurring-task.js')>()
  return {
    ...actual,
    hasRunningSessionsForTask: vi.fn(() => false),
    triggerRecurringTask: vi.fn(),
  }
})

vi.mock('../../src/services/message-delivery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/message-delivery.js')>()
  return {
    ...actual,
    deliverMessageToExternalAgents: vi.fn(),
    runMessageDeliveryScript: vi.fn().mockResolvedValue(undefined),
  }
})

// Mock recurring-rule 的 calculateNextRunAt
const { mockCalculateNextRunAt } = vi.hoisted(() => ({
  mockCalculateNextRunAt: vi.fn((_rule: string, _dtstart: number, _now: number) => 9999999999),
}))
vi.mock('../../src/services/recurring-rule.js', () => ({
  calculateNextRunAt: mockCalculateNextRunAt,
}))

import { getAgent } from '../../src/db/agents'
import { getRepo } from '../../src/db/repos'
import { closeSessionIfNull, listSessions, listUnfinishedSessions } from '../../src/db/sessions'
import { getStage } from '../../src/db/stages'
import { createTask, getTask, listTasks, updateTask } from '../../src/db/tasks'
import {
  broadcastTaskCreated,
  broadcastTaskEvent,
  broadcastTaskUpdated,
} from '../../src/handlers/broadcast'
import {
  closeAndChainRecurringTask,
  handleTaskClose,
  handleTaskCopy,
  handleTaskCreate,
  handleTaskGet,
  handleTaskList,
  handleTaskReopen,
  handleTaskTrigger,
  handleTaskUpdate,
  handleTaskUpdateAgents,
  handleTaskUpdateStage,
} from '../../src/handlers/task'
import { handleTaskEvent, handleTaskEventSync, listTaskEvents } from '../../src/handlers/task-event'
import type { HandlerCtx } from '../../src/rpc'
import {
  deliverMessageToExternalAgents,
  runMessageDeliveryScript,
} from '../../src/services/message-delivery'
import { hasRunningSessionsForTask, triggerRecurringTask } from '../../src/services/recurring-task'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {
      close: vi.fn().mockResolvedValue(undefined),
      registerPlaceholder: vi.fn(),
      get: vi.fn().mockReturnValue(undefined),
    } as unknown as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'repo1_1',
    num: 1,
    repo_id: 'repo1',
    title: 'Test task',
    description: '',
    status: 'open',
    agent_ids: [],
    last_event_id: 0,
    created_at: 0,
    updated_at: 0,
    closed_at: null,
    is_recurring: false,
    recurrence_rule: null,
    dtstart: null,
    last_triggered_at: null,
    recurring_agent_ids: [],
    next_run_at: null,
    stage: null,
    workflow_stage: 'discussing',
    paused_agent_ids: [],
    executor_agent_id: null,
    reviewer_agent_id: null,
    credential_ids: [],
    referenced_repo_ids: [],
    ...overrides,
  }
}

function makeSession(
  overrides: Partial<{
    id: string
    task_id: string
    agent_id: string
    workdir: string
    last_consumed_event_id: number
    created_at: number
    ended_at: number | null
  }> = {},
) {
  return {
    id: 's1',
    task_id: 'repo1_1',
    agent_id: 'a1',
    workdir: '/tmp',
    last_consumed_event_id: 0,
    created_at: 0,
    ended_at: null as number | null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
    id,
    display_name: id,
    provider_id: '',
    builtin_model: '',
    description: '',
    runtime_type: 'claude',
    message_delivery_mode: null,
    message_delivery_script: null,
    order: null,
    created_at: 0,
    updated_at: 0,
  }))
  vi.mocked(runMessageDeliveryScript).mockResolvedValue(undefined)
  vi.mocked(hasRunningSessionsForTask).mockReturnValue(false)
})

describe('handleTaskList', () => {
  it('returns tasks', async () => {
    vi.mocked(listTasks).mockReturnValue([makeTask()])
    const r = (await handleTaskList(makeCtx(), {})) as TaskRow[]
    expect(r).toHaveLength(1)
    expect(r[0].id).toBe('repo1_1')
  })

  it('passes filters', async () => {
    vi.mocked(listTasks).mockReturnValue([])
    await handleTaskList(makeCtx(), { repo_id: 'repo1', status: 'open' })
    expect(listTasks).toHaveBeenCalledWith(expect.anything(), {
      repoId: 'repo1',
      status: 'open',
    })
  })

  it('filters out tasks from test repos', async () => {
    vi.mocked(listTasks).mockReturnValue([
      makeTask({ id: 'r1_1', repo_id: 'r1' }),
      makeTask({ id: '__system_test___1', repo_id: '__system_test__' }),
      makeTask({ id: 'r2_1', repo_id: 'r2' }),
    ])
    vi.mocked(getRepo).mockImplementation((_db, id: string) => {
      if (id === '__system_test__') {
        return {
          id,
          repo_type: 'test',
          git_url: null,
          branch: 'main',
          description: null,
          subdirectory: null,
          local_path: null,
          allow_init_script: false,
          created_at: 0,
          updated_at: 0,
        }
      }
      return {
        id,
        repo_type: 'git',
        git_url: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        local_path: null,
        allow_init_script: false,
        created_at: 0,
        updated_at: 0,
      }
    })
    const result = await handleTaskList(makeCtx(), {})
    expect(result).toHaveLength(2)
    expect(result.map((t) => t.id)).toEqual(['r1_1', 'r2_1'])
  })
})

describe('handleTaskGet', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleTaskGet(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(handleTaskGet(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'TaskNotFound',
    })
  })

  it('returns task', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    const r = (await handleTaskGet(makeCtx(), { id: 'repo1_1' })) as TaskRow
    expect(r.id).toBe('repo1_1')
  })
})

describe('handleTaskCreate', () => {
  it('missing repo_id → InvalidParams', async () => {
    await expect(handleTaskCreate(makeCtx(), { title: 'Test' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('repo not found → RepoNotFound', async () => {
    vi.mocked(getRepo).mockReturnValue(undefined)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'x',
        title: 'Test',
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'RepoNotFound',
    })
  })

  it('success returns task and broadcasts task.created', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(makeTask({ id: 'repo1_1', title: 'New task' }))
    const r = (await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: 'New task',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.id).toBe('repo1_1')
    expect(r.title).toBe('New task')
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_created', title: 'New task' }),
      expect.anything(),
    )
    expect(broadcastTaskCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'repo1_1', title: 'New task' }),
    )
  })

  it('with description: saves description to DB but not to task_created event', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(
      makeTask({ id: 'repo1_1', title: 'New task', description: '详细描述内容' }),
    )
    await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: 'New task',
      description: '详细描述内容',
      author_id: 'boss',
      author_type: 'human',
    })
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    // task_created 事件不含 content（描述是任务状态从 DB 读）
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_created',
        title: 'New task',
      }),
      expect.anything(),
    )
    const callArg = (handleTaskEventSync as any).mock.calls[0][0]
    expect(callArg).not.toHaveProperty('content')
    // 验证 createTask 传入 description
    expect(createTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ description: '详细描述内容' }),
    )
  })

  it('without description: only creates task_created event', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(makeTask({ id: 'repo1_1', title: 'New task' }))
    await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: 'New task',
      author_id: 'boss',
      author_type: 'human',
    })
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_created' }),
      expect.anything(),
    )
  })

  it('with empty description: only creates task_created event', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(makeTask({ id: 'repo1_1', title: 'New task' }))
    await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: 'New task',
      description: '',
      author_id: 'boss',
      author_type: 'human',
    })
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
  })

  it('rejects an external Agent as a recurring executor', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(getAgent).mockReturnValueOnce({
      id: 'external',
      display_name: 'external',
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      created_at: 0,
      updated_at: 0,
    })

    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: 'Recurring',
        is_recurring: true,
        recurring_agent_ids: ['external'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })
})

describe('handleTaskUpdate', () => {
  it('not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(
      handleTaskUpdate(makeCtx(), {
        id: 'x',
        title: 'New',
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'TaskNotFound',
    })
  })

  it('updates title via direct DB update (no event)', async () => {
    const task = makeTask({ id: 'repo1_1' })
    const updatedTask = makeTask({ id: 'repo1_1', title: 'Updated' })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    const r = (await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      title: 'Updated',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.title).toBe('Updated')
    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({ title: 'Updated' }),
    )
    expect(handleTaskEvent).not.toHaveBeenCalled()
    expect(broadcastTaskUpdated).toHaveBeenCalled()
  })

  it('updates description via direct DB update', async () => {
    const task = makeTask({ id: 'repo1_1' })
    const updatedTask = makeTask({ id: 'repo1_1', description: 'New desc' })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    const r = (await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      description: 'New desc',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.description).toBe('New desc')
    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({ description: 'New desc' }),
    )
  })

  it('no title or description change skips DB update', async () => {
    const task = makeTask({ id: 'repo1_1' })
    vi.mocked(getTask).mockReturnValue(task)
    await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(handleTaskEvent).not.toHaveBeenCalled()
  })
})

describe('handleTaskUpdate — recurring 字段', () => {
  beforeEach(() => {
    vi.mocked(getTask).mockReset()
    vi.mocked(updateTask).mockReset()
    vi.mocked(handleTaskEvent).mockClear()
    mockCalculateNextRunAt.mockClear()
    mockCalculateNextRunAt.mockReturnValue(9999999999)
  })

  it('普通任务 → 重复任务（手动触发）', async () => {
    const task = makeTask({ id: 'repo1_1', is_recurring: false })
    const updated = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1'],
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)

    const r = await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1'],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        isRecurring: true,
        recurrenceRule: null,
        dtstart: null,
        recurringAgentIds: ['agent-1'],
        nextRunAt: null,
      }),
    )
    expect(r.is_recurring).toBe(true)
  })

  it('普通任务 → 重复任务（定时触发）', async () => {
    const now = Date.now()
    const task = makeTask({ id: 'repo1_1', is_recurring: false })
    const updated = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart: now,
      recurring_agent_ids: ['agent-1'],
      next_run_at: 9999999999,
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)
    mockCalculateNextRunAt.mockReturnValue(9999999999)

    const r = await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart: now,
      recurring_agent_ids: ['agent-1'],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        isRecurring: true,
        recurrenceRule: 'FREQ=DAILY',
        dtstart: now,
        recurringAgentIds: ['agent-1'],
        nextRunAt: 9999999999,
      }),
    )
    expect(mockCalculateNextRunAt).toHaveBeenCalledWith('FREQ=DAILY', now, expect.any(Number))
    expect(r.is_recurring).toBe(true)
  })

  it('重复任务 → 普通任务（保留配置字段以便复用）', async () => {
    const now = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart: now,
      recurring_agent_ids: ['agent-1'],
      next_run_at: 9999999999,
    })
    const updated = makeTask({ id: 'repo1_1', is_recurring: false })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)

    const r = await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      is_recurring: false,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        isRecurring: false,
        nextRunAt: null,
      }),
    )
    // 不应清除配置字段
    const updateCall = vi.mocked(updateTask).mock.calls[0][2]
    expect(updateCall).not.toHaveProperty('recurrenceRule')
    expect(updateCall).not.toHaveProperty('dtstart')
    expect(updateCall).not.toHaveProperty('recurringAgentIds')
    expect(r.is_recurring).toBe(false)
  })

  it('重复任务内部调整 recurrence_rule', async () => {
    const now = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart: now,
      recurring_agent_ids: ['agent-1'],
    })
    const updated = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=WEEKLY',
      dtstart: now,
      recurring_agent_ids: ['agent-1'],
      next_run_at: 9999999999,
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)
    mockCalculateNextRunAt.mockReturnValue(9999999999)

    await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      recurrence_rule: 'FREQ=WEEKLY',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        recurrenceRule: 'FREQ=WEEKLY',
        nextRunAt: 9999999999,
      }),
    )
    expect(mockCalculateNextRunAt).toHaveBeenCalledWith('FREQ=WEEKLY', now, expect.any(Number))
  })

  it('重复任务内部调整 recurring_agent_ids', async () => {
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1'],
    })
    const updated = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1', 'agent-2'],
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)

    await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      recurring_agent_ids: ['agent-1', 'agent-2'],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        recurringAgentIds: ['agent-1', 'agent-2'],
      }),
    )
    // agent_ids 变更不触发 next_run_at 重算
    expect(mockCalculateNextRunAt).not.toHaveBeenCalled()
  })

  it('拒绝将外部 Agent 配置为重复任务执行 Agent', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ is_recurring: true }))
    vi.mocked(getAgent).mockReturnValueOnce({
      id: 'external',
      display_name: 'external',
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      created_at: 0,
      updated_at: 0,
    })

    await expect(
      handleTaskUpdate(makeCtx(), {
        id: 'repo1_1',
        recurring_agent_ids: ['external'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('is_recurring=true 但未提供 recurring_agent_ids → 默认空数组（手动触发模式）', async () => {
    const task = makeTask({ id: 'repo1_1', is_recurring: false })
    const updated = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: [],
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)

    const r = await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      is_recurring: true,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        isRecurring: true,
        recurringAgentIds: [],
      }),
    )
    expect(r.is_recurring).toBe(true)
  })

  it('is_recurring=true 且 recurring_agent_ids=[] → 校验失败', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ id: 'repo1_1' }))

    await expect(
      handleTaskUpdate(makeCtx(), {
        id: 'repo1_1',
        is_recurring: true,
        recurring_agent_ids: [],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('定时触发但未提供 dtstart → 校验失败', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ id: 'repo1_1' }))

    await expect(
      handleTaskUpdate(makeCtx(), {
        id: 'repo1_1',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        recurring_agent_ids: ['agent-1'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('dtstart 早于 now - 1 天 → 校验失败', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ id: 'repo1_1' }))
    const oldDtstart = Date.now() - 2 * 24 * 60 * 60 * 1000 // 2 天前

    await expect(
      handleTaskUpdate(makeCtx(), {
        id: 'repo1_1',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart: oldDtstart,
        recurring_agent_ids: ['agent-1'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('更新后 next_run_at 正确重算', async () => {
    const now = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart: now,
      recurring_agent_ids: ['agent-1'],
    })
    const newDtstart = now + 100000
    const updated = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart: newDtstart,
      recurring_agent_ids: ['agent-1'],
      next_run_at: 8888888888,
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updated)
    vi.mocked(updateTask).mockReturnValue(updated)
    mockCalculateNextRunAt.mockReturnValue(8888888888)

    await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      dtstart: newDtstart,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        dtstart: newDtstart,
        nextRunAt: 8888888888,
      }),
    )
    expect(mockCalculateNextRunAt).toHaveBeenCalledWith(
      'FREQ=DAILY',
      newDtstart,
      expect.any(Number),
    )
  })

  it('不传 recurring 字段时行为不变', async () => {
    const task = makeTask({ id: 'repo1_1' })
    vi.mocked(getTask).mockReturnValue(task)

    await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    // 不应调用 updateTask（只走事件溯源）
    expect(updateTask).not.toHaveBeenCalled()
  })
})

describe('handleTaskClose', () => {
  it('not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(
      handleTaskClose(makeCtx(), {
        id: 'x',
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'TaskNotFound',
    })
  })

  it('returns closed task', async () => {
    const task = makeTask({ id: 'repo1_1' })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    const r = (await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.status).toBe('closed')
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_closed' }),
      expect.anything(),
    )
    expect(broadcastTaskUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'repo1_1', status: 'closed' }),
    )
  })

  it('closes active sessions when closing task (DB update delegated to onSessionClosed callback)', async () => {
    const task = makeTask({ id: 'repo1_1' })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(listUnfinishedSessions).mockReturnValue([makeSession()])
    // closeSessionIfNull 返回 undefined 表示 onSessionClosed 已处理（ended_at 不再为 NULL）
    vi.mocked(closeSessionIfNull).mockReturnValue(undefined)
    const ctx = makeCtx()
    await handleTaskClose(ctx, {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledWith([
      expect.objectContaining({ type: 'task_closed' }),
    ])
  })

  it('closes DB ended_at for sessions not in registry via closeSessionIfNull fallback', async () => {
    const task = makeTask({ id: 'repo1_1' })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(listUnfinishedSessions).mockReturnValue([makeSession()])
    // registry.close() 对不在 registry 中的 session 是 no-op
    // closeSessionIfNull 发现 ended_at IS NULL，设置并返回更新后的行
    const closedSession = makeSession({ ended_at: 12345 })
    vi.mocked(closeSessionIfNull).mockReturnValue(closedSession)
    const ctx = makeCtx()
    await handleTaskClose(ctx, {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledWith([
      expect.objectContaining({ type: 'task_closed' }),
    ])
  })
})

describe('handleTaskReopen', () => {
  it('not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(
      handleTaskReopen(makeCtx(), {
        id: 'x',
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'TaskNotFound',
    })
  })

  it('returns reopened task', async () => {
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
      agent_ids: ['a1', 'a2'],
      paused_agent_ids: ['a3'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    const reopenedTask = makeTask({
      id: 'repo1_1',
      status: 'open',
      closed_at: null,
      agent_ids: [],
      paused_agent_ids: ['a1', 'a2', 'a3'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(closedTask).mockReturnValueOnce(reopenedTask)
    const r = (await handleTaskReopen(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.status).toBe('open')
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_reopened' }),
      expect.anything(),
    )
    expect(broadcastTaskUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'repo1_1', status: 'open' }),
    )
  })

  it('reopen 保留成员和职责，将 active 成员全部暂停', async () => {
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
      agent_ids: ['a1', 'a2'],
      paused_agent_ids: ['a3'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    const reopenedTask = makeTask({
      id: 'repo1_1',
      status: 'open',
      closed_at: null,
      agent_ids: [],
      paused_agent_ids: ['a1', 'a2', 'a3'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(closedTask).mockReturnValueOnce(reopenedTask)

    const r = (await handleTaskReopen(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow

    expect(r.agent_ids).toEqual([])
    expect(r.paused_agent_ids).toEqual(['a1', 'a2', 'a3'])
    expect(r.executor_agent_id).toBe('a1')
    expect(r.reviewer_agent_id).toBe('a2')
    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)
    expect(handleTaskEventSync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'agents_updated',
        changes: [
          { action: 'pause_agent', agent_id: 'a1', from_status: 'active', to_status: 'paused' },
          { action: 'pause_agent', agent_id: 'a2', from_status: 'active', to_status: 'paused' },
        ],
      }),
      expect.anything(),
    )
  })

  it('已 open 的任务 reopen 不做任何操作', async () => {
    const openTask = makeTask({
      id: 'repo1_1',
      status: 'open',
      agent_ids: ['a1'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a1',
    })
    vi.mocked(getTask).mockReturnValueOnce(openTask)

    const r = (await handleTaskReopen(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow

    // 直接返回当前快照，不写事件
    expect(r.status).toBe('open')
    expect(r.agent_ids).toEqual(['a1'])
    expect(handleTaskEvent).not.toHaveBeenCalled()
    expect(broadcastTaskUpdated).not.toHaveBeenCalled()
  })
})

describe('handleTaskUpdateAgents', () => {
  it('not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'x',
        add: ['a1'],
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'TaskNotFound',
    })
  })

  it('empty add and remove → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'repo1_1',
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty arrays for add and remove → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'repo1_1',
        add: [],
        remove: [],
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('only add: returns task with new agent_ids and triggers session creation', async () => {
    const task = makeTask({ id: 'repo1_1', agent_ids: [] })
    const updatedTask = makeTask({ id: 'repo1_1', agent_ids: ['a1'] })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    const r = (await handleTaskUpdateAgents(makeCtx(), {
      id: 'repo1_1',
      add: ['a1'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.agent_ids).toContain('a1')
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agent_id: 'a1' },
          { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'a1' },
          { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'a1' },
        ],
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
  })

  it('rejects assigning an external delivery agent as a task member', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getAgent).mockReturnValue({
      id: 'external-reviewer',
      display_name: 'External reviewer',
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      created_at: 0,
      updated_at: 0,
    })

    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'repo1_1',
        add: ['external-reviewer'],
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('only pause: pauses agent (moves to paused_agent_ids) and closes session', async () => {
    const task = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1', 'a2'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    const updatedTask = makeTask({
      id: 'repo1_1',
      agent_ids: ['a2'],
      paused_agent_ids: ['a1'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    vi.mocked(listSessions).mockReturnValue([makeSession()])
    const ctx = makeCtx()
    const r = (await handleTaskUpdateAgents(ctx, {
      id: 'repo1_1',
      pause: ['a1'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.agent_ids).not.toContain('a1')
    expect(r.agent_ids).toContain('a2')
    expect(r.paused_agent_ids).toContain('a1')
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agents_updated',
        changes: [
          { action: 'pause_agent', agent_id: 'a1', from_status: 'active', to_status: 'paused' },
        ],
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
  })

  it('both add and pause: pauses agent, adds new agent', async () => {
    const task = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a1',
    })
    const updatedTask = makeTask({
      id: 'repo1_1',
      agent_ids: ['a2'],
      paused_agent_ids: ['a1'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    vi.mocked(listSessions).mockReturnValue([makeSession()])
    const ctx = makeCtx()
    const r = (await handleTaskUpdateAgents(ctx, {
      id: 'repo1_1',
      add: ['a2'],
      pause: ['a1'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow
    expect(r.agent_ids).toContain('a2')
    expect(r.agent_ids).not.toContain('a1')
    expect(r.paused_agent_ids).toContain('a1')
    // Single agents_updated event with all operations
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agent_id: 'a2' },
          { action: 'assign_role', role: 'reviewer', from_agent_id: 'a1', to_agent_id: 'a2' },
          { action: 'pause_agent', agent_id: 'a1', from_status: 'active', to_status: 'paused' },
        ],
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
  })

  it('resume paused agent: reopen closed session', async () => {
    const task = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1'],
      paused_agent_ids: ['a2'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    const updatedTask = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1', 'a2'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    // Return a closed session for the paused agent
    const closedSession = makeSession({
      id: 's-a2-old',
      agent_id: 'a2',
      task_id: 'repo1_1',
    })
    closedSession.ended_at = 1000
    vi.mocked(listSessions).mockReturnValue([closedSession])

    const r = (await handleTaskUpdateAgents(makeCtx(), {
      id: 'repo1_1',
      add: ['a2'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow

    expect(r.agent_ids).toContain('a2')
    expect(r.paused_agent_ids).not.toContain('a2')
    // Should emit canonical resume change
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agents_updated',
        changes: [
          { action: 'resume_agent', agent_id: 'a2', from_status: 'paused', to_status: 'active' },
        ],
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
  })

  it('add paused agent with only abandoned sessions → creates new session', async () => {
    const task = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1'],
      paused_agent_ids: ['a2'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    const updatedTask = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1', 'a2'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    // listSessions 返回 abandoned session → 无法 reopen → fallback 新建
    const abandonedSession = makeSession({
      id: 's-a2-abandoned',
      agent_id: 'a2',
      task_id: 'repo1_1',
    })
    abandonedSession.ended_at = 1000
    abandonedSession.ended_reason = 'abandoned'
    vi.mocked(listSessions).mockReturnValue([abandonedSession])

    await handleTaskUpdateAgents(makeCtx(), {
      id: 'repo1_1',
      add: ['a2'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
  })

  it('mutual exclusion: agents_updated.add cleans up paused_agent_ids', async () => {
    // If stage/recurring incorrectly uses agents_updated to add a paused agent,
    // the projection layer should still maintain mutual exclusion
    const task = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1'],
      paused_agent_ids: ['a2'],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    const updatedTask = makeTask({
      id: 'repo1_1',
      agent_ids: ['a1', 'a2'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: 'a2',
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    vi.mocked(listSessions).mockReturnValue([])

    const r = (await handleTaskUpdateAgents(makeCtx(), {
      id: 'repo1_1',
      add: ['a2'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })) as TaskRow

    // a2 should be in agent_ids and NOT in paused_agent_ids
    expect(r.agent_ids).toContain('a2')
    expect(r.paused_agent_ids).not.toContain('a2')
  })

  it('add ∩ pause 重叠 → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'repo1_1',
        add: ['a1'],
        pause: ['a1'],
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'ConflictingAgentChange',
    })
  })

  it('add ∩ remove 重叠 → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'repo1_1',
        add: ['a1'],
        remove: ['a1'],
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'ConflictingAgentChange',
    })
  })

  it('pause ∩ remove 重叠 → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    await expect(
      handleTaskUpdateAgents(makeCtx(), {
        id: 'repo1_1',
        pause: ['a1'],
        remove: ['a1'],
        author_id: 'claude-dev',
        author_task_id: 'test-task-1',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'ConflictingAgentChange',
    })
  })
})

describe('task handlers 透传 author', () => {
  it('handleTaskCreate 透传 author_id 和 author_type', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(makeTask({ id: 'repo1_1', title: 'New' }))
    await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: 'New',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_created',
        author_id: 'claude-dev',
        author_type: 'agent',
      }),
      expect.anything(),
    )
  })

  it('handleTaskCreate 支持 human author（Boss 调用）', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(makeTask({ id: 'repo1_1', title: 'New' }))
    await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: 'New',
      author_id: 'boss',
      author_type: 'human',
    })
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({
        author_id: 'boss',
        author_type: 'human',
      }),
      expect.anything(),
    )
  })

  it('handleTaskCreate 缺少 author_id → InvalidParams', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: 'New',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('handleTaskCreate 缺少 author_type → InvalidParams', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: 'New',
        author_id: 'claude-dev',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('handleTaskUpdate 通过 updateTask 直接更新 title', async () => {
    const task = makeTask({ id: 'repo1_1' })
    const updatedTask = makeTask({ id: 'repo1_1', title: 'Updated' })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      title: 'Updated',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({ title: 'Updated' }),
    )
  })

  it('handleTaskClose 透传 author', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getTask).mockReturnValue(makeTask({ status: 'closed', closed_at: Date.now() }))
    await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_closed',
        author_id: 'claude-dev',
        author_type: 'agent',
      }),
      expect.anything(),
    )
  })

  it('handleTaskReopen 透传 author', async () => {
    vi.mocked(getTask).mockReturnValueOnce(makeTask({ status: 'closed', closed_at: Date.now() }))
    vi.mocked(getTask).mockReturnValueOnce(makeTask({ status: 'open' }))
    await handleTaskReopen(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_reopened',
        author_id: 'claude-dev',
        author_type: 'agent',
      }),
      expect.anything(),
    )
  })

  it('handleTaskUpdateAgents 透传 author', async () => {
    vi.mocked(getTask).mockReturnValueOnce(makeTask({ agent_ids: [], paused_agent_ids: [] }))
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: ['a1'], paused_agent_ids: [] }))
    await handleTaskUpdateAgents(makeCtx(), {
      id: 'repo1_1',
      add: ['a1'],
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agents_updated',
        author_id: 'claude-dev',
        author_type: 'agent',
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
  })
})

describe('handleTaskUpdateStage', () => {
  beforeEach(() => {
    vi.mocked(handleTaskEvent).mockClear()
    vi.mocked(handleTaskEvent).mockResolvedValue(undefined)
    vi.mocked(getTask).mockReset()
    vi.mocked(getStage).mockReset()
  })

  it('成功更新 stage（无 auto_comment）', async () => {
    const taskInitial = makeTask({ stage: null })
    const taskUpdated = makeTask({ stage: 'in-progress' })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      return callCount === 1 ? taskInitial : taskUpdated
    })
    vi.mocked(getStage).mockReturnValue({
      id: 'in-progress',
      auto_comment: null,
      mentioned_agent_ids: [],
      created_at: 0,
      updated_at: 0,
    })

    const r = await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'in-progress',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(r.stage).toBe('in-progress')
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'stage_changed',
        old_stage: null,
        new_stage: 'in-progress',
        author_id: 'boss',
        author_type: 'human',
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
  })

  it('StageNotFound 错误', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ stage: null }))
    vi.mocked(getStage).mockReturnValue(undefined)

    await expect(
      handleTaskUpdateStage(makeCtx(), {
        id: 'repo1_1',
        stage: 'nonexistent',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'StageNotFound' })
  })

  it('阶段未变更时短路', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ stage: 'in-progress' }))
    vi.mocked(getStage).mockReturnValue(undefined)

    const r = await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'in-progress',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(r.stage).toBe('in-progress')
    expect(handleTaskEvent).not.toHaveBeenCalled()
    expect(getStage).not.toHaveBeenCalled()
  })

  it('清除阶段（stage=null）', async () => {
    const taskInitial = makeTask({ stage: 'in-progress' })
    const taskCleared = makeTask({ stage: null })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      return callCount === 1 ? taskInitial : taskCleared
    })

    const r = await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: null,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(r.stage).toBeNull()
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'stage_changed',
        old_stage: 'in-progress',
        new_stage: null,
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
    // null stage 不需要查询 getStage
    expect(getStage).not.toHaveBeenCalled()
  })

  it('auto_comment 嵌入 stage_changed 事件的 content 字段', async () => {
    const taskInitial = makeTask({ stage: null })
    const taskUpdated = makeTask({ stage: 'review' })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      return callCount === 1 ? taskInitial : taskUpdated
    })
    vi.mocked(getStage).mockReturnValue({
      id: 'review',
      auto_comment: '任务已进入 review 阶段',
      mentioned_agent_ids: [],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'review',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'stage_changed',
        new_stage: 'review',
        content: '任务已进入 review 阶段',
      }),
      expect.objectContaining({ registry: expect.anything() }),
    )
  })

  it('mentioned_agent_ids 写入独立的 agents_updated 事件', async () => {
    const taskInitial = makeTask({ stage: null, agent_ids: [] })
    const taskAfterStage = makeTask({ stage: 'deploy', agent_ids: [] })
    const taskAfterAgents = makeTask({
      stage: 'deploy',
      agent_ids: ['deploy-agent', 'monitor-agent'],
    })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      if (callCount === 1) return taskInitial
      if (callCount === 2) return taskAfterStage
      return taskAfterAgents
    })
    vi.mocked(getStage).mockReturnValue({
      id: 'deploy',
      auto_comment: null,
      mentioned_agent_ids: ['deploy-agent', 'monitor-agent'],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'deploy',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(handleTaskEvent).toHaveBeenCalledTimes(2)
    expect(handleTaskEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'stage_changed',
      }),
    )
    expect(handleTaskEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: 'agents_updated' }),
    )
    expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
  })

  it('mentioned_agent_ids 跳过已分配的 agent', async () => {
    const taskWithAgent = makeTask({
      stage: null,
      agent_ids: ['deploy-agent'],
    })
    const taskAfterStage = makeTask({
      stage: 'deploy',
      agent_ids: ['deploy-agent'],
    })
    const taskAfterAgents = makeTask({
      stage: 'deploy',
      agent_ids: ['deploy-agent', 'monitor-agent'],
    })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      if (callCount === 1) return taskWithAgent
      if (callCount === 2) return taskAfterStage
      return taskAfterAgents
    })
    vi.mocked(getStage).mockReturnValue({
      id: 'deploy',
      auto_comment: null,
      mentioned_agent_ids: ['deploy-agent', 'monitor-agent'],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'deploy',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(handleTaskEvent).toHaveBeenCalledTimes(2)
    expect(handleTaskEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'agents_updated' }),
    )
  })

  it('auto_comment 与 mentioned_agent_ids 分别写 stage 与成员事件', async () => {
    const taskInitial = makeTask({ stage: null, agent_ids: [] })
    const taskAfterStage = makeTask({ stage: 'qa', agent_ids: [] })
    const taskAfterAgents = makeTask({ stage: 'qa', agent_ids: ['qa-agent'] })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      if (callCount === 1) return taskInitial
      if (callCount === 2) return taskAfterStage
      return taskAfterAgents
    })
    vi.mocked(getStage).mockReturnValue({
      id: 'qa',
      auto_comment: '进入 QA 阶段',
      mentioned_agent_ids: ['qa-agent'],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'qa',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(handleTaskEvent).toHaveBeenCalledTimes(2)
    expect(handleTaskEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'stage_changed',
        content: '进入 QA 阶段',
      }),
    )
  })

  it('delivers a stage message to an external agent without assigning it', async () => {
    const taskInitial = makeTask({ stage: null, agent_ids: [] })
    const taskUpdated = makeTask({ stage: 'review', agent_ids: [] })
    vi.mocked(getTask).mockReturnValue(taskUpdated).mockReturnValueOnce(taskInitial)
    vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      created_at: 0,
      updated_at: 0,
    }))
    vi.mocked(handleTaskEvent).mockImplementationOnce(async (event) => ({ ...event, id: 9 }))
    vi.mocked(getStage).mockReturnValue({
      id: 'review',
      auto_comment: '[@external](mention://agent/external-reviewer) review this',
      mentioned_agent_ids: ['external-reviewer'],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'review',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(handleTaskEventSync).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'agents_updated' }),
      expect.anything(),
    )
    expect(deliverMessageToExternalAgents).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 9,
        content: '[@external](mention://agent/external-reviewer) review this',
        task_id: 'repo1_1',
      }),
      expect.objectContaining({ id: 'repo1_1' }),
      [expect.objectContaining({ id: 'external-reviewer' })],
      'task-lifecycle',
    )
  })

  it('routes an explicit stage comment mention to an external Agent', async () => {
    const taskInitial = makeTask({ stage: null, agent_ids: [] })
    const taskUpdated = makeTask({ stage: 'review', agent_ids: [] })
    vi.mocked(getTask).mockReturnValue(taskUpdated).mockReturnValueOnce(taskInitial)
    vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      created_at: 0,
      updated_at: 0,
    }))
    vi.mocked(handleTaskEvent).mockImplementationOnce(async (event) => ({ ...event, id: 10 }))
    vi.mocked(getStage).mockReturnValue({
      id: 'review',
      auto_comment: null,
      mentioned_agent_ids: [],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'review',
      comment: '[@external](mention://agent/external-reviewer) review this',
      author_id: 'boss',
      author_type: 'human',
    })

    expect(deliverMessageToExternalAgents).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 10,
        content: '[@external](mention://agent/external-reviewer) review this',
      }),
      expect.objectContaining({ id: 'repo1_1' }),
      [expect.objectContaining({ id: 'external-reviewer' })],
      'task-lifecycle',
    )
  })

  it('mentioned_agent_ids 忽略不存在的 agent（日志 + 过滤）', async () => {
    // Mock getAgent: deploy-agent 存在, ghost-agent 不存在
    vi.mocked(getAgent).mockImplementation((_db, id: string) => {
      if (id === 'ghost-agent') return undefined as any
      return {
        id,
        display_name: id,
        provider_id: '',
        description: '',
        runtime_type: 'claude',
        order: null,
        created_at: 0,
        updated_at: 0,
      }
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const taskInitial = makeTask({ stage: null, agent_ids: [] })
    const taskAfterStage = makeTask({ stage: 'deploy', agent_ids: [] })
    const taskAfterAgents = makeTask({ stage: 'deploy', agent_ids: ['deploy-agent'] })
    let callCount = 0
    vi.mocked(getTask).mockImplementation(() => {
      callCount++
      if (callCount === 1) return taskInitial
      if (callCount === 2) return taskAfterStage
      return taskAfterAgents
    })
    vi.mocked(getStage).mockReturnValue({
      id: 'deploy',
      auto_comment: null,
      mentioned_agent_ids: ['deploy-agent', 'ghost-agent'],
      created_at: 0,
      updated_at: 0,
    })

    await handleTaskUpdateStage(makeCtx(), {
      id: 'repo1_1',
      stage: 'deploy',
      author_id: 'boss',
      author_type: 'human',
    })

    // 只分配存在的 agent，ghost-agent 被过滤
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('忽略不存在的 Agent: "ghost-agent"'),
    )
    expect(handleTaskEvent).toHaveBeenCalledTimes(2)
    expect(handleTaskEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'agents_updated' }),
    )
    expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)

    warnSpy.mockRestore()
  })

  it('TaskNotFound 错误', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)

    await expect(
      handleTaskUpdateStage(makeCtx(), {
        id: 'nonexistent',
        stage: 'in-progress',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'TaskNotFound' })
  })
})

describe('handleTaskClose — 重复任务链式创建', () => {
  it('close recurring 任务 → 创建新任务（继承模板字段）', async () => {
    const dtstart = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
    })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    const newTask = makeTask({
      id: 'repo1_2',
      num: 2,
      title: task.title,
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
    })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const result = await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    // 验证 createTask 被调用，继承模板字段
    expect(createTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        repo_id: 'repo1',
        title: task.title,
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart,
        recurring_agent_ids: ['agent-1'],
      }),
    )

    // 验证 handleTaskEventSync 被调用（task_closed + task_created + 2 tasks_linked = 4 次）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(4)
    // 1st: task_closed（关闭原任务）
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'task_closed', task_id: 'repo1_1' }),
      expect.anything(),
    )
    // 2nd: task_created（新任务，author 为 system）
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'task_created',
        task_id: 'repo1_2',
        title: 'Test task',
        author_id: null,
        author_type: 'system',
      }),
      expect.anything(),
    )
    // 3rd: tasks_linked（原 → 新）
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: 'tasks_linked',
        task_id: 'repo1_1',
        related_task_id: 'repo1_2',
        author_id: null,
        author_type: 'system',
      }),
      expect.anything(),
    )
    // 4th: tasks_linked（新 → 原）
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        type: 'tasks_linked',
        task_id: 'repo1_2',
        related_task_id: 'repo1_1',
        author_id: null,
        author_type: 'system',
      }),
      expect.anything(),
    )

    // 验证广播
    expect(broadcastTaskCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo1_2' }))
    expect(broadcastTaskEvent).toHaveBeenCalledTimes(4) // task_closed + task_created + 2 tasks_linked

    // 返回关闭的原任务
    expect(result.status).toBe('closed')
  })

  it('close recurring 任务 → 有 description 时复制用户评论', async () => {
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1'],
    })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    const newTask = makeTask({ id: 'repo1_2', num: 2 })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([
      {
        id: 1,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 100,
        content: '第一条评论',
      },
      {
        id: 2,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 200,
        content: '第二条评论',
      },
      {
        id: 3,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: 'agent-1',
        author_type: 'agent',
        created_at: 300,
        content: 'Agent 回复',
      },
    ])

    await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    // task_closed + task_created + 2 tasks_linked = 4 次（不再收集用户评论）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(4)

    // 验证广播
    expect(broadcastTaskEvent).toHaveBeenCalledTimes(4)
  })

  it('close recurring 任务 → 不再收集用户评论（直接用模板 description）', async () => {
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1'],
    })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    const newTask = makeTask({ id: 'repo1_2', num: 2 })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([
      {
        id: 1,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 100,
        content: '用户评论',
      },
    ])

    await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    // 4 次：task_closed + task_created + 2 tasks_linked（无 comment）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(4)
    const callTypes = vi.mocked(handleTaskEventSync).mock.calls.map((c) => c[0].type)
    expect(callTypes).not.toContain('comment')
  })

  it('close 非 recurring 任务 → 不创建新任务', async () => {
    const task = makeTask({ id: 'repo1_1', is_recurring: false })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(createTask).mockReset()

    await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    // 只写 task_closed 事件，不创建新任务，不创建关联
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_closed', task_id: 'repo1_1' }),
      expect.anything(),
    )
    expect(createTask).not.toHaveBeenCalled()
    expect(broadcastTaskCreated).not.toHaveBeenCalled()
  })
})

describe('handleTaskClose — 永久关闭重复任务', () => {
  it('permanent close recurring 任务 → 不创建新实例，清除 is_recurring + next_run_at', async () => {
    const dtstart = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
      last_triggered_at: 1700000000000,
      next_run_at: 1800000000000,
    })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
      is_recurring: false,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
      last_triggered_at: 1700000000000,
      next_run_at: null,
    })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)

    const result = await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      permanent: true,
      author_id: 'boss',
      author_type: 'human',
    })

    // 不应创建新任务
    expect(createTask).not.toHaveBeenCalled()
    expect(broadcastTaskCreated).not.toHaveBeenCalled()

    // 只写 task_closed 事件
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_closed', task_id: 'repo1_1' }),
      expect.anything(),
    )

    // updateTask 被调用：清除 isRecurring 和 nextRunAt，但保留其他字段
    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        isRecurring: false,
        nextRunAt: null,
      }),
    )
    // 不应清除 recurrenceRule, dtstart, recurringAgentIds
    const updateCall = vi.mocked(updateTask).mock.calls[0][2]
    expect(updateCall).not.toHaveProperty('recurrenceRule')
    expect(updateCall).not.toHaveProperty('dtstart')
    expect(updateCall).not.toHaveProperty('recurringAgentIds')

    expect(result.status).toBe('closed')
  })

  it('permanent close 保留 recurring 字段便于复用', async () => {
    const dtstart = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=WEEKLY',
      dtstart,
      recurring_agent_ids: ['agent-1', 'agent-2'],
      last_triggered_at: 1700000000000,
    })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
      is_recurring: false,
      recurrence_rule: 'FREQ=WEEKLY',
      dtstart,
      recurring_agent_ids: ['agent-1', 'agent-2'],
      last_triggered_at: 1700000000000,
      next_run_at: null,
    })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)

    const result = await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      permanent: true,
      author_id: 'boss',
      author_type: 'human',
    })

    // 返回的 task 中 is_recurring 为 false，next_run_at 为 null
    expect(result.is_recurring).toBe(false)
    expect(result.next_run_at).toBeNull()
    // 但其他 recurring 字段保留
    expect(result.recurrence_rule).toBe('FREQ=WEEKLY')
    expect(result.dtstart).toBe(dtstart)
    expect(result.recurring_agent_ids).toEqual(['agent-1', 'agent-2'])
    expect(result.last_triggered_at).toBe(1700000000000)
  })

  it('permanent close 非 recurring 任务 → 正常关闭（无额外操作）', async () => {
    const task = makeTask({ id: 'repo1_1', is_recurring: false })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)

    await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      permanent: true,
      author_id: 'boss',
      author_type: 'human',
    })

    // 普通任务 + permanent: 行为和普通关闭一样
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(handleTaskEventSync).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_closed' }),
      expect.anything(),
    )
    expect(createTask).not.toHaveBeenCalled()
    // 非 recurring 任务不会调用 updateTask 清除 recurring 字段
    expect(updateTask).not.toHaveBeenCalled()
  })

  it('permanent=false（或不传）重复任务 → 保持链式创建行为', async () => {
    const dtstart = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
    })
    const closedTask = makeTask({
      id: 'repo1_1',
      status: 'closed',
      closed_at: Date.now(),
    })
    const newTask = makeTask({ id: 'repo1_2', num: 2 })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(closedTask)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([])

    // permanent=false
    await handleTaskClose(makeCtx(), {
      id: 'repo1_1',
      permanent: false,
      author_id: 'claude-dev',
      author_task_id: 'test-task-1',
      author_type: 'agent',
    })

    // 仍创建新任务
    expect(createTask).toHaveBeenCalled()
    expect(broadcastTaskCreated).toHaveBeenCalled()
    expect(handleTaskEventSync).toHaveBeenCalledTimes(4) // task_closed + task_created + 2 tasks_linked
  })

  it('复活闭环：永久关闭后 update is_recurring=true 从保留配置恢复', async () => {
    const dtstart = Date.now()
    // 模拟永久关闭后的任务状态
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: false,
      recurrence_rule: 'FREQ=WEEKLY',
      dtstart,
      recurring_agent_ids: ['agent-1', 'agent-2'],
      last_triggered_at: 1700000000000,
      next_run_at: null,
    })
    const updatedTask = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=WEEKLY',
      dtstart,
      recurring_agent_ids: ['agent-1', 'agent-2'],
      last_triggered_at: 1700000000000,
      next_run_at: 9999999999,
    })
    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(updatedTask)
    vi.mocked(updateTask).mockReturnValue(updatedTask)
    mockCalculateNextRunAt.mockReturnValue(9999999999)

    const r = (await handleTaskUpdate(makeCtx(), {
      id: 'repo1_1',
      is_recurring: true,
      author_id: 'boss',
      author_type: 'human',
    })) as TaskRow

    // 应从保留的配置字段恢复
    expect(updateTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      expect.objectContaining({
        isRecurring: true,
        recurrenceRule: 'FREQ=WEEKLY',
        dtstart,
        recurringAgentIds: ['agent-1', 'agent-2'],
        nextRunAt: 9999999999,
      }),
    )
    expect(r.is_recurring).toBe(true)
    expect(r.recurrence_rule).toBe('FREQ=WEEKLY')
    expect(r.recurring_agent_ids).toEqual(['agent-1', 'agent-2'])
  })
})

describe('handleTaskTrigger — 手动重复触发滚动实例', () => {
  it('首次触发直接启动当前实例', async () => {
    const current = makeTask({ is_recurring: true, recurring_agent_ids: ['agent-1'] })
    vi.mocked(getTask).mockReturnValue(current)
    vi.mocked(triggerRecurringTask).mockResolvedValue(current)

    const result = await handleTaskTrigger(makeCtx(), {
      id: current.id,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(triggerRecurringTask).toHaveBeenCalledWith(
      expect.anything(),
      current.id,
      'boss',
      'human',
      null,
    )
    expect(createTask).not.toHaveBeenCalled()
    expect(result).toMatchObject({ id: current.id })
  })

  it('空闲且已经触发过时关闭旧实例并启动新实例', async () => {
    const current = makeTask({
      is_recurring: true,
      agent_ids: ['agent-1'],
      recurring_agent_ids: ['agent-1'],
    })
    const next = makeTask({
      id: 'repo1_2',
      num: 2,
      is_recurring: true,
      workflow_stage: 'developing',
      recurring_agent_ids: ['agent-1'],
    })
    vi.mocked(getTask).mockImplementation((_db, id) => (id === next.id ? next : current))
    vi.mocked(createTask).mockReturnValue(next)
    vi.mocked(triggerRecurringTask).mockResolvedValue(next)

    const result = await handleTaskTrigger(makeCtx(), {
      id: current.id,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(createTask).toHaveBeenCalled()
    expect(triggerRecurringTask).toHaveBeenCalledWith(
      expect.anything(),
      next.id,
      'boss',
      'human',
      null,
    )
    expect(result).toMatchObject({ id: next.id, workflow_stage: 'developing' })
  })

  it('忙碌实例保持幂等，不滚动到新实例', async () => {
    const current = makeTask({
      is_recurring: true,
      agent_ids: ['agent-1'],
      recurring_agent_ids: ['agent-1'],
    })
    vi.mocked(getTask).mockReturnValue(current)
    vi.mocked(hasRunningSessionsForTask).mockReturnValue(true)
    vi.mocked(triggerRecurringTask).mockResolvedValue(current)

    const result = await handleTaskTrigger(makeCtx(), {
      id: current.id,
      author_id: 'boss',
      author_type: 'human',
    })

    expect(createTask).not.toHaveBeenCalled()
    expect(triggerRecurringTask).toHaveBeenCalledWith(
      expect.anything(),
      current.id,
      'boss',
      'human',
      null,
    )
    expect(result).toMatchObject({ id: current.id })
  })
})

describe('closeAndChainRecurringTask — 模板 description 继承', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getTask).mockReset()
    vi.mocked(listTaskEvents).mockReset()
    vi.mocked(listUnfinishedSessions).mockReturnValue([])
    vi.mocked(createTask).mockReset()
    vi.mocked(handleTaskEventSync).mockClear()
    vi.mocked(broadcastTaskCreated).mockClear()
  })

  it('链式创建继承 description 到新任务 DB 但不写入 task_created 事件', async () => {
    const dtstart = Date.now()
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
      description: '模板描述内容',
    })
    const newTask = makeTask({
      id: 'repo1_2',
      num: 2,
      title: task.title,
      description: '模板描述内容',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
    })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(newTask)
    vi.mocked(createTask).mockReturnValue(newTask)

    await closeAndChainRecurringTask(makeCtx(), 'repo1_1')

    // 4 次：task_closed + task_created + 2×tasks_linked（无 comment）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(4)
    // task_created 事件不含 content（描述是任务状态从 DB 读）
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'task_created',
        task_id: 'repo1_2',
        author_id: null,
        author_type: 'system',
      }),
      expect.anything(),
    )
    const createdEvent = vi.mocked(handleTaskEventSync).mock.calls[1][0]
    expect(createdEvent).not.toHaveProperty('content')
    // createTask 仍然传了 description
    expect(createTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ description: '模板描述内容' }),
    )
    const callTypes = vi.mocked(handleTaskEventSync).mock.calls.map((c) => c[0].type)
    expect(callTypes).not.toContain('comment')
  })

  it('模板 description 为空时不写 content', async () => {
    const task = makeTask({
      id: 'repo1_1',
      is_recurring: true,
      recurring_agent_ids: ['agent-1'],
      description: '',
    })
    const newTask = makeTask({ id: 'repo1_2', num: 2 })

    vi.mocked(getTask).mockReturnValueOnce(task).mockReturnValueOnce(newTask)
    vi.mocked(createTask).mockReturnValue(newTask)

    await closeAndChainRecurringTask(makeCtx(), 'repo1_1')

    expect(handleTaskEventSync).toHaveBeenCalledTimes(4)
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'task_created',
        task_id: 'repo1_2',
      }),
      expect.anything(),
    )
    // task_created 不应有 content
    const createdEvent = vi.mocked(handleTaskEventSync).mock.calls[1][0]
    expect(createdEvent).not.toHaveProperty('content')
  })

  it('非重复任务直接跳过不报错', async () => {
    const task = makeTask({ id: 'repo1_1', is_recurring: false })

    vi.mocked(getTask).mockReturnValueOnce(task)

    await closeAndChainRecurringTask(makeCtx(), 'repo1_1')

    expect(handleTaskEventSync).not.toHaveBeenCalled()
    expect(broadcastTaskCreated).not.toHaveBeenCalled()
  })

  it('已关闭任务直接跳过', async () => {
    const task = makeTask({ id: 'repo1_1', status: 'closed' })

    vi.mocked(getTask).mockReturnValueOnce(task)

    await closeAndChainRecurringTask(makeCtx(), 'repo1_1')

    expect(handleTaskEventSync).not.toHaveBeenCalled()
  })
})

describe('handleTaskCopy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getTask).mockReset()
    vi.mocked(getRepo).mockReset()
    vi.mocked(createTask).mockReset()
    vi.mocked(listUnfinishedSessions).mockReset()
    vi.mocked(listUnfinishedSessions).mockReturnValue([])
    vi.mocked(listTaskEvents).mockReturnValue([])
    vi.mocked(handleTaskEventSync).mockClear()
    vi.mocked(broadcastTaskCreated).mockClear()
    vi.mocked(broadcastTaskEvent).mockClear()
  })

  it('missing id → InvalidParams', async () => {
    await expect(
      handleTaskCopy(makeCtx(), {
        target_repo_id: 'repoB',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('missing target_repo_id → InvalidParams', async () => {
    await expect(
      handleTaskCopy(makeCtx(), {
        id: 'repoA_1',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('task not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(
      handleTaskCopy(makeCtx(), {
        id: 'repoA_1',
        target_repo_id: 'repoB',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'TaskNotFound' })
  })

  it('target repo not found → RepoNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ repo_id: 'repoA' }))
    vi.mocked(getRepo).mockReturnValue(undefined)
    await expect(
      handleTaskCopy(makeCtx(), {
        id: 'repoA_1',
        target_repo_id: 'repoB',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'RepoNotFound' })
  })

  it('same repo → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ id: 'repoA_1', repo_id: 'repoA' }))
    vi.mocked(getRepo).mockReturnValue({ id: 'repoA' } as any)
    await expect(
      handleTaskCopy(makeCtx(), {
        id: 'repoA_1',
        target_repo_id: 'repoA',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('active sessions → TaskHasActiveSessions', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ id: 'repoA_1', repo_id: 'repoA' }))
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(listUnfinishedSessions).mockReturnValue([makeSession({ task_id: 'repoA_1' })])
    await expect(
      handleTaskCopy(makeCtx(), {
        id: 'repoA_1',
        target_repo_id: 'repoB',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'TaskHasActiveSessions' })
  })

  it('recurring task → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(
      makeTask({
        id: 'repoA_1',
        repo_id: 'repoA',
        is_recurring: true,
        recurring_agent_ids: ['a1'],
      }),
    )
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    await expect(
      handleTaskCopy(makeCtx(), {
        id: 'repoA_1',
        target_repo_id: 'repoB',
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('success: open task → creates new task, copies comments, links, closes old', async () => {
    const sourceTask = makeTask({
      id: 'repoA_1',
      num: 1,
      repo_id: 'repoA',
      title: 'Test task',
    })
    const newTask = makeTask({
      id: 'repoB_1',
      num: 1,
      repo_id: 'repoB',
      title: 'Test task',
    })

    vi.mocked(getTask)
      .mockReturnValueOnce(sourceTask) // initial check
      .mockReturnValueOnce(sourceTask) // inside transaction: getTask for old task (optional)
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([
      {
        id: 1,
        task_id: 'repoA_1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 100,
        content: '第一条评论',
      } as any,
      {
        id: 2,
        task_id: 'repoA_1',
        type: 'comment',
        author_id: 'agent-1',
        author_type: 'agent',
        created_at: 200,
        content: 'Agent 回复',
      } as any,
    ])

    const result = await handleTaskCopy(makeCtx(), {
      id: 'repoA_1',
      target_repo_id: 'repoB',
      author_id: 'boss',
      author_type: 'human',
    })

    // 返回新任务
    expect(result.id).toBe('repoB_1')
    expect(result.title).toBe('Test task')

    // createTask 被调用：标题复制，标签不复制
    expect(createTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        repo_id: 'repoB',
        title: 'Test task',
      }),
    )

    // 验证事件写入顺序：
    // 1. task_created (新任务)
    // 2-3. 2 条 comment 复制
    // 4. system comment → 新任务
    // 5. system comment → 旧任务
    // 6-7. 2 × tasks_linked
    // 8. task_closed (旧任务)
    // = 8 次 handleTaskEventSync
    expect(handleTaskEventSync).toHaveBeenCalledTimes(8)

    // 1st: task_created
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'task_created', task_id: 'repoB_1' }),
      expect.anything(),
    )

    // 2nd-3rd: copied comments
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoB_1',
        content: '第一条评论',
        author_id: 'boss',
        author_type: 'human',
      }),
      expect.anything(),
    )
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoB_1',
        content: 'Agent 回复',
        author_id: 'agent-1',
        author_type: 'agent',
      }),
      expect.anything(),
    )

    // 4th: system comment → 新任务
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoB_1',
        author_id: null,
        author_type: 'system',
      }),
      expect.anything(),
    )

    // 5th: system comment → 旧任务
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      5,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoA_1',
        author_id: null,
        author_type: 'system',
      }),
      expect.anything(),
    )

    // 6th-7th: tasks_linked
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      6,
      expect.objectContaining({
        type: 'tasks_linked',
        task_id: 'repoA_1',
        related_task_id: 'repoB_1',
      }),
      expect.anything(),
    )
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      7,
      expect.objectContaining({
        type: 'tasks_linked',
        task_id: 'repoB_1',
        related_task_id: 'repoA_1',
      }),
      expect.anything(),
    )

    // 8th: task_closed
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      8,
      expect.objectContaining({
        type: 'task_closed',
        task_id: 'repoA_1',
        author_id: 'boss',
        author_type: 'human',
      }),
      expect.anything(),
    )

    // 广播
    expect(broadcastTaskCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'repoB_1' }))
    expect(broadcastTaskEvent).toHaveBeenCalledTimes(8)
  })

  it('success: already closed task → does not emit task_closed again', async () => {
    const sourceTask = makeTask({
      id: 'repoA_1',
      repo_id: 'repoA',
      title: 'Closed task',
      status: 'closed',
      closed_at: Date.now(),
    })
    const newTask = makeTask({
      id: 'repoB_1',
      repo_id: 'repoB',
      title: 'Closed task',
    })

    vi.mocked(getTask).mockReturnValueOnce(sourceTask)
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([])

    await handleTaskCopy(makeCtx(), {
      id: 'repoA_1',
      target_repo_id: 'repoB',
      author_id: 'boss',
      author_type: 'human',
    })

    // task_created + system comment × 2 + tasks_linked × 2 = 5 次
    // 没有 task_closed（已关闭）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(5)

    const eventTypes = (handleTaskEventSync as any).mock.calls.map((c: any) => c[0].type)
    expect(eventTypes).not.toContain('task_closed')
  })

  it('success: no comments → only creates task + system comments + links', async () => {
    const sourceTask = makeTask({
      id: 'repoA_1',
      repo_id: 'repoA',
      title: 'No comments',
    })
    const newTask = makeTask({
      id: 'repoB_1',
      repo_id: 'repoB',
      title: 'No comments',
    })

    vi.mocked(getTask).mockReturnValueOnce(sourceTask)
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([])

    await handleTaskCopy(makeCtx(), {
      id: 'repoA_1',
      target_repo_id: 'repoB',
      author_id: 'boss',
      author_type: 'human',
    })

    // task_created + system comment × 2 + tasks_linked × 2 + task_closed = 6
    expect(handleTaskEventSync).toHaveBeenCalledTimes(6)
  })

  it('system comments contain task mention links', async () => {
    const sourceTask = makeTask({
      id: 'repoA_1',
      repo_id: 'repoA',
      title: 'Test',
    })
    const newTask = makeTask({
      id: 'repoB_1',
      repo_id: 'repoB',
      title: 'Test',
    })

    vi.mocked(getTask).mockReturnValueOnce(sourceTask)
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([])

    await handleTaskCopy(makeCtx(), {
      id: 'repoA_1',
      target_repo_id: 'repoB',
      author_id: 'boss',
      author_type: 'human',
    })

    // 新任务上的系统评论：引用旧任务
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoB_1',
        content: expect.stringContaining('#repoA_1') as unknown,
      }),
      expect.anything(),
    )

    // 旧任务上的系统评论：引用新任务
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoA_1',
        content: expect.stringContaining('#repoB_1') as unknown,
      }),
      expect.anything(),
    )
  })

  it('comment events preserve original timestamps', async () => {
    const sourceTask = makeTask({
      id: 'repoA_1',
      repo_id: 'repoA',
      title: 'Test',
    })
    const newTask = makeTask({
      id: 'repoB_1',
      repo_id: 'repoB',
      title: 'Test',
    })

    vi.mocked(getTask).mockReturnValueOnce(sourceTask)
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([
      {
        id: 1,
        task_id: 'repoA_1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 999888777,
        content: 'Original timestamp',
      } as any,
    ])

    await handleTaskCopy(makeCtx(), {
      id: 'repoA_1',
      target_repo_id: 'repoB',
      author_id: 'boss',
      author_type: 'human',
    })

    // 复制的评论保留了原始时间戳（未超过 now，不需 clamp）
    expect(handleTaskEventSync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'comment',
        task_id: 'repoB_1',
        content: 'Original timestamp',
        created_at: 999888777,
      }),
      expect.anything(),
    )
  })

  it('comment with future timestamp clamped to now - 1', async () => {
    // Mock Date.now() 消除 1ms 时间戳竞态：测试和被测代码各调用一次 Date.now()，
    // 若两者相差 ≥1ms，被测代码的 Math.min(futureTs, now-1) 可能 >= 测试中捕获的 now。
    const fixedNow = 1_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const now = Date.now()
    const futureTs = now + 999999

    const sourceTask = makeTask({
      id: 'repoA_1',
      repo_id: 'repoA',
      title: 'Test',
    })
    const newTask = makeTask({
      id: 'repoB_1',
      repo_id: 'repoB',
      title: 'Test',
    })

    vi.mocked(getTask).mockReturnValueOnce(sourceTask)
    vi.mocked(getRepo).mockReturnValue({ id: 'repoB' } as any)
    vi.mocked(createTask).mockReturnValue(newTask)
    vi.mocked(listTaskEvents).mockReturnValue([
      {
        id: 1,
        task_id: 'repoA_1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: futureTs,
        content: 'Future timestamp',
      } as any,
    ])

    await handleTaskCopy(makeCtx(), {
      id: 'repoA_1',
      target_repo_id: 'repoB',
      author_id: 'boss',
      author_type: 'human',
    })

    // 复制的评论时间戳被 clamp 到 now - 1（不超过系统评论）
    const clampedTs = (handleTaskEventSync as any).mock.calls[1][0].created_at
    expect(clampedTs).toBeLessThanOrEqual(now - 1)
  })
})
