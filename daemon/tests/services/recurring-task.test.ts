/**
 * recurring-task.ts 单元测试
 *
 * 覆盖：
 * - 前置检查各种错误（任务不存在、非重复、已关闭、未配置 agent）
 * - 空闲场景（无 running session）：写事件 + 启动 agent + 推进 dtstart/next_run_at
 * - 忙碌场景（有 running session）：跳过写事件和启动 agent，但仍推进 next_run_at
 * - dtstart 推进正确
 * - 手动触发模式（recurrence_rule=null）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

const sessionCoordinator = vi.hoisted(() => ({
  onTaskEventsCommitted: vi.fn().mockResolvedValue(undefined),
}))

// 模块级 mock
const mockUpdate = vi.fn(() => ({
  set: () => ({ where: () => ({ run: () => ({ changes: 1 }) }) }),
}))
vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({
    transaction: (fn: (tx: unknown) => unknown) => fn({ update: mockUpdate }),
    update: mockUpdate,
  })),
}))

vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(),
}))

vi.mock('../../src/db/sessions.js', () => ({
  listSessions: vi.fn(() => []),
}))

vi.mock('../../src/db/schema.js', () => ({
  tasks: {},
}))

vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEventSync: vi.fn((event) => ({ ...event, id: 1 })),
}))

vi.mock('../../src/handlers/broadcast.js', () => ({ broadcastTaskEvent: vi.fn() }))

vi.mock('../../src/services/task-session-coordinator.js', () => ({
  getTaskSessionCoordinator: vi.fn(() => sessionCoordinator),
}))

vi.mock('../../src/services/recurring-rule.js', () => ({
  advanceAndCalcNext: vi.fn(),
}))

vi.mock('../../src/services/session-service.js', () => ({
  ensureAgentSessionsStarted: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/services/task-storage-capacity.js', () => ({
  assertTaskStorageCanCreate: vi.fn().mockResolvedValue(undefined),
}))

import { listSessions } from '../../src/db/sessions'
import { getTask } from '../../src/db/tasks'
import { handleTaskEventSync } from '../../src/handlers/task-event'
import type { HandlerCtx } from '../../src/rpc'
import { advanceAndCalcNext } from '../../src/services/recurring-rule'
import { triggerRecurringTask } from '../../src/services/recurring-task'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(registryOverrides?: Partial<SessionRegistry>): HandlerCtx {
  return {
    registry: {
      close: vi.fn().mockResolvedValue(undefined),
      registerPlaceholder: vi.fn(),
      get: vi.fn().mockReturnValue(undefined),
      ...registryOverrides,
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
    status: 'open',

    agent_ids: [],
    last_event_id: 0,
    created_at: 0,
    updated_at: 0,
    closed_at: null,
    is_recurring: true,
    recurrence_rule: 'FREQ=DAILY',
    dtstart: 1700000000000,
    last_triggered_at: null,
    recurring_agent_ids: ['agent-1'],
    next_run_at: 1700000000000,
    stage: null,
    paused_agent_ids: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(advanceAndCalcNext).mockReturnValue({
    newDtstart: 1800000000000,
    nextRunAt: 1800000000000,
  })
  // 默认：无 session（空闲状态）
  vi.mocked(listSessions).mockReturnValue([])
})

describe('triggerRecurringTask — 前置检查', () => {
  it('任务不存在 → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(triggerRecurringTask(makeCtx(), 'repo1_99', null, 'system')).rejects.toMatchObject(
      { code: 'TaskNotFound' },
    )
  })

  it('不是重复任务 → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ is_recurring: false }))
    await expect(triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('任务已关闭 → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ status: 'closed' }))
    await expect(triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('未配置 agent → InvalidParams', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ recurring_agent_ids: [] }))
    await expect(triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })
})

describe('triggerRecurringTask — 空闲场景（真触发）', () => {
  it('写 task_triggered + agents_updated 事件且保留当前成员', async () => {
    // 即使 agent_ids 非空，只要无 running session 就应写事件
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: ['old-agent'] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', 'boss', 'human')

    // handleTaskEventSync 至少调用 2 次（triggered + agents_updated）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)
    const eventTypes = vi.mocked(handleTaskEventSync).mock.calls.map((c) => c[0].type)
    expect(eventTypes).toContain('task_triggered')
    expect(eventTypes).toContain('agents_updated')

    // agents_updated 只确保 recurring 成员，不得移除当前成员或职责持有人
    const agentsCall = vi.mocked(handleTaskEventSync).mock.calls[1][0]
    expect(agentsCall.type).toBe('agents_updated')
    expect(agentsCall.changes).toEqual([
      { action: 'assign_agent', agent_id: 'agent-1' },
      {
        action: 'assign_role',
        role: 'reviewer',
        from_agent_id: 'old-agent',
        to_agent_id: 'agent-1',
      },
    ])
  })

  it('commits the event batch through the session coordinator', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system', null)
    expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
  })

  it('调用 advanceAndCalcNext 推进 dtstart', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')

    expect(advanceAndCalcNext).toHaveBeenCalledWith('FREQ=DAILY', 1700000000000, expect.any(Number))
  })
})

describe('triggerRecurringTask — 忙碌场景（有 running session）', () => {
  function makeBusyCtx() {
    return makeCtx({
      get: vi.fn().mockReturnValue({ status: 'turn-running' }),
    })
  }

  beforeEach(() => {
    // listSessions 返回一个活跃 session
    vi.mocked(listSessions).mockReturnValue([
      {
        id: 'session-1',
        task_id: 'repo1_1',
        agent_id: 'agent-1',
        workdir: '/tmp',
        last_consumed_event_id: 0,
        created_at: Date.now(),
        ended_at: null,
      },
    ])
  })

  it('有 running session 时不写事件', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeBusyCtx(), 'repo1_1', null, 'system')

    // 只推进 next_run_at，不写事件
    expect(handleTaskEventSync).not.toHaveBeenCalled()
  })

  it('有 running session 时不启动 agent', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeBusyCtx(), 'repo1_1', null, 'system')
    await new Promise((r) => setImmediate(r))

    expect(sessionCoordinator.onTaskEventsCommitted).not.toHaveBeenCalled()
  })

  it('有 running session 时仍推进 next_run_at', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: ['agent-1'] }))
    await triggerRecurringTask(makeBusyCtx(), 'repo1_1', null, 'system')

    expect(advanceAndCalcNext).toHaveBeenCalled()
  })

  it('registry 中 entry 为 idle 状态视为空闲', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    const ctx = makeCtx({
      get: vi.fn().mockReturnValue({ status: 'idle' }),
    })
    await triggerRecurringTask(ctx, 'repo1_1', null, 'system')

    // idle 状态 → 空闲 → 写事件
    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)
  })
})

describe('triggerRecurringTask — 手动触发模式', () => {
  it('recurrence_rule=null：不调用 advanceAndCalcNext', async () => {
    vi.mocked(getTask).mockReturnValue(
      makeTask({
        recurrence_rule: null,
        dtstart: null,
        agent_ids: [],
      }),
    )
    await triggerRecurringTask(makeCtx(), 'repo1_1', 'boss', 'human')

    expect(advanceAndCalcNext).not.toHaveBeenCalled()
    // 仍写事件
    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)
  })
})
