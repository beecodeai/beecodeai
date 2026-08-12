/**
 * recurring-scheduler.ts 单元测试
 *
 * 覆盖：
 * - startRecurringScheduler / stopRecurringScheduler 幂等性
 * - isRecurringSchedulerRunning 状态
 * - tick 防重入（tickRunning）
 * - agent_ids 为空 → trigger（首次触发，启动 Agent）
 * - agent_ids 非空 + 空闲 → close+chain（Agent 执行完毕）
 * - 忙碌时推进 next_run_at（不触发不关闭）
 * - 失败兜底
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRow } from '../../src/db/tasks'

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../src/db/tasks.js', () => ({
  listDueRecurringTasks: vi.fn((): TaskRow[] => []),
  getTask: vi.fn(),
  updateTaskNextRunAt: vi.fn(),
}))

const { mockHasRunningSessionsForTask, mockTriggerRecurringTask } = vi.hoisted(() => ({
  mockHasRunningSessionsForTask: vi.fn((): boolean => false),
  mockTriggerRecurringTask: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/services/recurring-task.js', () => ({
  hasRunningSessionsForTask: mockHasRunningSessionsForTask,
  triggerRecurringTask: mockTriggerRecurringTask,
}))

const { mockCloseAndChainRecurringTask } = vi.hoisted(() => ({
  mockCloseAndChainRecurringTask: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/handlers/task.js', () => ({
  closeAndChainRecurringTask: mockCloseAndChainRecurringTask,
}))

vi.mock('../../src/services/recurring-rule.js', () => ({
  calculateNextRunAt: vi.fn((): number | null => null),
}))

import { getTask, listDueRecurringTasks, updateTaskNextRunAt } from '../../src/db/tasks'
import type { HandlerCtx } from '../../src/rpc'
import { calculateNextRunAt } from '../../src/services/recurring-rule'
import {
  isRecurringSchedulerRunning,
  runOnce,
  startRecurringScheduler,
  stopRecurringScheduler,
} from '../../src/services/recurring-scheduler'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test',
  }
}

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'repo1_1',
    num: 1,
    repo_id: 'repo1',
    title: 'Test',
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
    workflow_stage: 'developing',
    privileged_mode: false,
    paused_agent_ids: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  stopRecurringScheduler()
  mockHasRunningSessionsForTask.mockReturnValue(false)
})

afterEach(() => {
  stopRecurringScheduler()
})

describe('startRecurringScheduler / stopRecurringScheduler', () => {
  it('启动后 isRecurringSchedulerRunning=true', () => {
    expect(isRecurringSchedulerRunning()).toBe(false)
    startRecurringScheduler(makeCtx(), 1000)
    expect(isRecurringSchedulerRunning()).toBe(true)
  })

  it('停止后 isRecurringSchedulerRunning=false', () => {
    startRecurringScheduler(makeCtx(), 1000)
    stopRecurringScheduler()
    expect(isRecurringSchedulerRunning()).toBe(false)
  })

  it('重复启动是幂等的', () => {
    startRecurringScheduler(makeCtx(), 1000)
    startRecurringScheduler(makeCtx(), 1000)
    expect(isRecurringSchedulerRunning()).toBe(true)
  })

  it('重复停止是幂等的', () => {
    stopRecurringScheduler()
    stopRecurringScheduler()
    expect(isRecurringSchedulerRunning()).toBe(false)
  })
})

describe('tick — 空闲 + agent_ids 为空 → 首次触发', () => {
  it('agent_ids 为空时调用 triggerRecurringTask（而非 close）', async () => {
    const task = makeTask({ agent_ids: [] })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(getTask).mockReturnValue(task)
    mockHasRunningSessionsForTask.mockReturnValue(false)

    await runOnce(makeCtx())

    expect(mockTriggerRecurringTask).toHaveBeenCalledWith(
      expect.anything(),
      'repo1_1',
      null,
      'system',
      null,
    )
    expect(mockCloseAndChainRecurringTask).not.toHaveBeenCalled()
  })
})

describe('tick — 空闲 + agent_ids 非空 → close+chain', () => {
  it('agent_ids 非空时调用 closeAndChainRecurringTask（而非 trigger）', async () => {
    const task = makeTask({ agent_ids: ['agent-1'] })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(getTask).mockReturnValue(task)
    mockHasRunningSessionsForTask.mockReturnValue(false)

    await runOnce(makeCtx())

    expect(mockCloseAndChainRecurringTask).toHaveBeenCalledWith(expect.anything(), 'repo1_1')
    expect(mockTriggerRecurringTask).not.toHaveBeenCalled()
  })
})

describe('tick — 忙碌场景', () => {
  it('忙碌时推进 next_run_at 但不触发不关闭', async () => {
    const task = makeTask()
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(getTask).mockReturnValue(task)
    mockHasRunningSessionsForTask.mockReturnValue(true)
    vi.mocked(calculateNextRunAt).mockReturnValue(9999999999)

    await runOnce(makeCtx())

    expect(mockTriggerRecurringTask).not.toHaveBeenCalled()
    expect(mockCloseAndChainRecurringTask).not.toHaveBeenCalled()
    expect(updateTaskNextRunAt).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 9999999999)
  })
})

describe('tick — 错误处理', () => {
  it('triggerRecurringTask 失败时进入兜底', async () => {
    const task = makeTask({ agent_ids: [] })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(getTask).mockReturnValue(task)
    mockTriggerRecurringTask.mockRejectedValue(new Error('trigger failed'))
    vi.mocked(calculateNextRunAt).mockReturnValue(8888888888)

    await runOnce(makeCtx())

    expect(calculateNextRunAt).toHaveBeenCalled()
    expect(updateTaskNextRunAt).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 8888888888)
  })

  it('closeAndChainRecurringTask 失败时进入兜底', async () => {
    const task = makeTask({ agent_ids: ['agent-1'] })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(getTask).mockReturnValue(task)
    mockCloseAndChainRecurringTask.mockRejectedValue(new Error('close failed'))
    vi.mocked(calculateNextRunAt).mockReturnValue(7777777777)

    await runOnce(makeCtx())

    expect(calculateNextRunAt).toHaveBeenCalled()
    expect(updateTaskNextRunAt).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 7777777777)
  })

  it('单个任务失败不影响其他任务', async () => {
    const task1 = makeTask({ id: 'repo1_1', agent_ids: ['agent-1'] })
    const task2 = makeTask({ id: 'repo1_2', agent_ids: [] })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task1, task2])
    mockHasRunningSessionsForTask.mockReturnValue(false) // both idle
    // getTask 按 taskId 返回不同任务
    vi.mocked(getTask).mockImplementation((_db, id) => {
      if (id === 'repo1_1') return task1
      if (id === 'repo1_2') return task2
      return undefined
    })
    mockCloseAndChainRecurringTask.mockRejectedValueOnce(new Error('network'))
    mockTriggerRecurringTask.mockResolvedValueOnce(undefined)

    await runOnce(makeCtx())

    // Both tasks processed
    expect(mockCloseAndChainRecurringTask).toHaveBeenCalledTimes(1)
    expect(mockTriggerRecurringTask).toHaveBeenCalledTimes(1)
    // Failed task enters fallback
    expect(calculateNextRunAt).toHaveBeenCalled()
    expect(updateTaskNextRunAt).toHaveBeenCalled()
  })

  it('无到期任务时不触发任何操作', async () => {
    vi.mocked(listDueRecurringTasks).mockReturnValue([])
    await runOnce(makeCtx())
    expect(mockTriggerRecurringTask).not.toHaveBeenCalled()
    expect(mockCloseAndChainRecurringTask).not.toHaveBeenCalled()
  })

  it('已关闭任务跳过不更新 next_run_at', async () => {
    const task = makeTask({ status: 'closed', agent_ids: ['agent-1'] })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(getTask).mockReturnValue(task)
    mockCloseAndChainRecurringTask.mockRejectedValue(new Error('close failed'))

    await runOnce(makeCtx())

    // 任务已关闭，兜底不更新 next_run_at
    expect(updateTaskNextRunAt).not.toHaveBeenCalled()
  })
})
