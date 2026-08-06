/**
 * handlers/task.ts — 重复任务相关测试
 *
 * 覆盖：
 * - 创建带所有字段的重复任务（成功）
 * - 创建不带可选字段的普通任务（成功，默认值正确）
 * - 按 is_recurring=true / false 筛选
 * - 非法 RRULE 被拒
 * - is_recurring=true 但 recurring_agent_ids=[] 被拒
 * - is_recurring=true 且 recurrence_rule=null（手动触发模式，成功）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

vi.mock('../../src/db/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/agents.js')>()
  return {
    ...actual,
    getAgent: vi.fn((_db, id: string) => ({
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
    })),
  }
})

vi.mock('../../src/db/tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/tasks.js')>()
  return {
    ...actual,
    listTasks: vi.fn(),
    getTask: vi.fn(),
    createTask: vi.fn(),
  }
})

vi.mock('../../src/db/repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/repos.js')>()
  return {
    ...actual,
    getRepo: vi.fn(),
  }
})

vi.mock('../../src/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    listSessions: vi.fn(() => []),
    listUnfinishedSessions: vi.fn(() => []),
    closeSession: vi.fn(),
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
    transaction: vi.fn((cb: (tx: unknown) => unknown) => cb({})),
  })),
}))

vi.mock('../../src/handlers/task-event.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/handlers/task-event.js')>()
  return {
    ...actual,
    handleTaskEvent: vi.fn().mockResolvedValue(undefined),
    handleTaskEventSync: vi.fn(),
    listTaskEvents: vi.fn(() => []),
  }
})

vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastTaskCreated: vi.fn(),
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

import { getRepo } from '../../src/db/repos'
import { createTask, listTasks } from '../../src/db/tasks'
import { handleTaskCreate, handleTaskList } from '../../src/handlers/task'
import type { HandlerCtx } from '../../src/rpc'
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
    workflow_stage: 'discussing',
    privileged_mode: false,
    paused_agent_ids: [],
    executor_agent_id: null,
    reviewer_agent_id: null,
    credential_ids: [],
    referenced_repo_ids: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleTaskCreate — 重复任务', () => {
  it('创建带所有字段的重复任务（成功）', async () => {
    const dtstart = Date.now()
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(
      makeTask({
        id: 'repo1_1',
        title: '每日站会',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart,
        recurring_agent_ids: ['agent-1'],
      }),
    )
    const r = (await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: '每日站会',
      is_recurring: true,
      recurrence_rule: 'FREQ=DAILY',
      dtstart,
      recurring_agent_ids: ['agent-1'],
      author_id: 'boss',
      author_type: 'human',
    })) as TaskRow
    expect(r.is_recurring).toBe(true)
    expect(r.recurrence_rule).toBe('FREQ=DAILY')
    expect(r.dtstart).toBe(dtstart)
    expect(r.recurring_agent_ids).toEqual(['agent-1'])
    expect(createTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart,
        recurring_agent_ids: ['agent-1'],
      }),
    )
  })

  it('创建不带可选字段的普通任务（成功，默认值正确）', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(makeTask({ id: 'repo1_1', title: '普通任务' }))
    const r = (await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: '普通任务',
      author_id: 'boss',
      author_type: 'human',
    })) as TaskRow
    expect(r.is_recurring).toBe(false)
    expect(r.recurrence_rule).toBeNull()
    expect(r.dtstart).toBeNull()
    expect(r.recurring_agent_ids).toEqual([])
    expect(createTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        is_recurring: undefined,
        recurrence_rule: undefined,
        dtstart: undefined,
        recurring_agent_ids: undefined,
      }),
    )
  })

  it('is_recurring=true 且 recurrence_rule=null（手动触发模式，成功）', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    vi.mocked(createTask).mockReturnValue(
      makeTask({
        id: 'repo1_1',
        title: '手动触发任务',
        is_recurring: true,
        recurrence_rule: null,
        dtstart: null,
        recurring_agent_ids: ['agent-2'],
      }),
    )
    const r = (await handleTaskCreate(makeCtx(), {
      repo_id: 'repo1',
      title: '手动触发任务',
      is_recurring: true,
      recurrence_rule: null,
      recurring_agent_ids: ['agent-2'],
      author_id: 'boss',
      author_type: 'human',
    })) as TaskRow
    expect(r.is_recurring).toBe(true)
    expect(r.recurrence_rule).toBeNull()
    expect(r.recurring_agent_ids).toEqual(['agent-2'])
  })

  it('非法 RRULE 被拒', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: '无效规则',
        is_recurring: true,
        recurrence_rule: 'FREQ=INVALID',
        dtstart: Date.now(),
        recurring_agent_ids: ['agent-1'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('is_recurring=true 但缺少 dtstart 被拒', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: '缺少 dtstart',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        recurring_agent_ids: ['agent-1'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('is_recurring=true 但 recurring_agent_ids=[] 被拒', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: '缺少 agent',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart: Date.now(),
        recurring_agent_ids: [],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('is_recurring=true 但缺少 recurring_agent_ids 被拒', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: '缺少 agent',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart: Date.now(),
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('DTSTART 早于 1 天前被拒（性能保护）', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: '远古 dtstart',
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
        dtstart: Date.now() - 7 * 24 * 60 * 60 * 1000,
        recurring_agent_ids: ['agent-1'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('SECONDLY 频率被拒', async () => {
    vi.mocked(getRepo).mockReturnValue({ id: 'repo1' } as any)
    await expect(
      handleTaskCreate(makeCtx(), {
        repo_id: 'repo1',
        title: '秒级触发',
        is_recurring: true,
        recurrence_rule: 'FREQ=SECONDLY',
        dtstart: Date.now(),
        recurring_agent_ids: ['agent-1'],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })
})

describe('handleTaskList — 按 is_recurring 筛选', () => {
  it('按 is_recurring=true 筛选', async () => {
    vi.mocked(listTasks).mockReturnValue([makeTask({ is_recurring: true })])
    const r = (await handleTaskList(makeCtx(), { is_recurring: true })) as TaskRow[]
    expect(r).toHaveLength(1)
    expect(r[0].is_recurring).toBe(true)
    expect(listTasks).toHaveBeenCalledWith(expect.anything(), {
      repoId: undefined,
      status: undefined,
      isRecurring: true,
    })
  })

  it('按 is_recurring=false 筛选', async () => {
    vi.mocked(listTasks).mockReturnValue([makeTask({ is_recurring: false })])
    const r = (await handleTaskList(makeCtx(), { is_recurring: false })) as TaskRow[]
    expect(r).toHaveLength(1)
    expect(r[0].is_recurring).toBe(false)
    expect(listTasks).toHaveBeenCalledWith(expect.anything(), {
      repoId: undefined,
      status: undefined,
      isRecurring: false,
    })
  })

  it('不传 is_recurring 时不筛选', async () => {
    vi.mocked(listTasks).mockReturnValue([makeTask()])
    await handleTaskList(makeCtx(), {})
    expect(listTasks).toHaveBeenCalledWith(expect.anything(), {
      repoId: undefined,
      status: undefined,
      isRecurring: undefined,
    })
  })
})
