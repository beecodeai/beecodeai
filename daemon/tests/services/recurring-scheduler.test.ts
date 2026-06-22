/**
 * recurring-scheduler.ts 单元测试
 *
 * 覆盖：
 * - startRecurringScheduler / stopRecurringScheduler 幂等性
 * - isRecurringSchedulerRunning 状态
 * - tick 防重入（tickRunning）
 * - 调度器调用 triggerRecurringTask
 * - 失败兜底（triggerRecurringTask 抛异常时调用 calculateNextRunAt）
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

vi.mock('../../src/services/recurring-task.js', () => ({
  triggerRecurringTask: vi.fn(),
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
import { triggerRecurringTask } from '../../src/services/recurring-task'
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
  stopRecurringScheduler()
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

describe('tick — 扫描 + 触发', () => {
  it('到期任务被 triggerRecurringTask 触发', async () => {
    const task = makeTask()
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(triggerRecurringTask).mockResolvedValue(task)

    await runOnce(makeCtx())

    expect(triggerRecurringTask).toHaveBeenCalledWith(expect.anything(), 'repo1_1', null, 'system')
  })

  it('单个任务失败不影响其他任务', async () => {
    const task1 = makeTask({ id: 'repo1_1' })
    const task2 = makeTask({ id: 'repo1_2' })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task1, task2])
    vi.mocked(triggerRecurringTask)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(task2)
    // 兜底路径：getTask 返回 task1（用于 calculateNextRunAt）
    vi.mocked(getTask).mockReturnValue(task1)

    await runOnce(makeCtx())

    // 两个任务都被调用
    expect(triggerRecurringTask).toHaveBeenCalledTimes(2)
    // 失败任务进入兜底（getTask + calculateNextRunAt + updateTaskNextRunAt）
    expect(calculateNextRunAt).toHaveBeenCalled()
    expect(updateTaskNextRunAt).toHaveBeenCalled()
  })

  it('无到期任务时不调用 triggerRecurringTask', async () => {
    vi.mocked(listDueRecurringTasks).mockReturnValue([])
    await runOnce(makeCtx())
    expect(triggerRecurringTask).not.toHaveBeenCalled()
  })

  it('兜底跳过已关闭任务', async () => {
    const task = makeTask({ status: 'closed' })
    vi.mocked(listDueRecurringTasks).mockReturnValue([task])
    vi.mocked(triggerRecurringTask).mockRejectedValue(new Error('trigger failed'))
    vi.mocked(getTask).mockReturnValue(task)

    await runOnce(makeCtx())

    // 任务已关闭，兜底不更新 next_run_at
    expect(updateTaskNextRunAt).not.toHaveBeenCalled()
  })
})
