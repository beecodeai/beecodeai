/**
 * recurring-task.ts 单元测试
 *
 * 覆盖：
 * - 前置检查各种错误（任务不存在、非重复、已关闭、未配置 agent）
 * - 空闲场景：写事件 + 启动 agent + 推进 dtstart/next_run_at
 * - 幂等场景：跳过启动 agent，但仍推进 next_run_at
 * - dtstart 推进正确
 * - 手动触发模式（recurrence_rule=null）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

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

vi.mock('../../src/db/schema.js', () => ({
  tasks: {},
}))

vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEventSync: vi.fn(),
}))

vi.mock('../../src/services/recurring-rule.js', () => ({
  advanceAndCalcNext: vi.fn(),
}))

vi.mock('../../src/services/session-service.js', () => ({
  ensureAgentSessionsStarted: vi.fn().mockResolvedValue(undefined),
}))

import { getTask } from '../../src/db/tasks'
import { handleTaskEventSync } from '../../src/handlers/task-event'
import type { HandlerCtx } from '../../src/rpc'
import { advanceAndCalcNext } from '../../src/services/recurring-rule'
import { triggerRecurringTask } from '../../src/services/recurring-task'
import { ensureAgentSessionsStarted } from '../../src/services/session-service'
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
    status: 'open',
    labels: [],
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
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(advanceAndCalcNext).mockReturnValue({
    newDtstart: 1800000000000,
    nextRunAt: 1800000000000,
  })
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
  it('写 task_triggered + agents_updated 事件', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', 'boss', 'human')

    // handleTaskEventSync 至少调用 2 次（triggered + agents_updated）
    expect(handleTaskEventSync).toHaveBeenCalledTimes(2)
    const eventTypes = vi.mocked(handleTaskEventSync).mock.calls.map((c) => c[0].type)
    expect(eventTypes).toContain('task_triggered')
    expect(eventTypes).toContain('agents_updated')
  })

  it('异步启动 agent（ensureAgentSessionsStarted）', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')
    // 等待异步任务
    await new Promise((r) => setImmediate(r))
    expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'repo1_1',
      ['agent-1'],
    )
  })

  it('调用 advanceAndCalcNext 推进 dtstart', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: [] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')

    expect(advanceAndCalcNext).toHaveBeenCalledWith('FREQ=DAILY', 1700000000000, expect.any(Number))
  })
})

describe('triggerRecurringTask — 幂等场景', () => {
  it('agent_ids 非空时不写事件', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: ['agent-1'] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')

    expect(handleTaskEventSync).not.toHaveBeenCalled()
  })

  it('agent_ids 非空时不启动 agent', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: ['agent-1'] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')
    await new Promise((r) => setImmediate(r))

    expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()
  })

  it('agent_ids 非空时仍推进 next_run_at', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask({ agent_ids: ['agent-1'] }))
    await triggerRecurringTask(makeCtx(), 'repo1_1', null, 'system')

    expect(advanceAndCalcNext).toHaveBeenCalled()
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
