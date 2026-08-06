/**
 * task-events 单元测试 (v4.3 三类事件模型 — per-task)
 *
 * 验证 daemon 推送的 task-event 帧分发到 taskStore.applyEvent 的逻辑：
 * - 所有 9 种 TaskEvent 类型（含 workflow_action）
 *   都直接走 taskStore.applyEvent（状态机投影）
 * - title_changed 已废弃，daemon 不再产生
 * - 缺失 task_id 字段时不抛错（warn 后跳过）
 * - 未知事件类型不打断
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── Mock stores ─────────────────────────────────────────────────────────

const taskStoreMock = {
  applyEvent: vi.fn(),
  loadTask: vi.fn(),
}
const setTaskStoreState = vi.fn()
const updateTaskLastEventId = vi.fn()

vi.mock('@/services/task-store.js', () => ({
  useTaskStore: {
    getState: () => taskStoreMock,
    setState: setTaskStoreState,
  },
}))

vi.mock('@/services/subscription-registry.js', () => ({
  subscriptionRegistry: {
    updateTaskLastEventId,
  },
}))

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(() => {
  taskStoreMock.applyEvent.mockReset()
  taskStoreMock.loadTask.mockReset().mockResolvedValue(undefined)
  setTaskStoreState.mockReset()
  updateTaskLastEventId.mockReset()
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('handleTaskEvent', () => {
  const baseEvent = {
    id: 1,
    task_id: 'task-1',
    author_id: 'boss' as const,
    author_type: 'human' as const,
    created_at: 1,
  }

  it('task_created 事件 → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ ...baseEvent, type: 'task_created', title: 't', repo_id: 'r' })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledTimes(1)
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_created', task_id: 'task-1' }),
    )
  })

  it('agents_updated → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ ...baseEvent, type: 'agents_updated', add: ['a1'], remove: [] })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'agents_updated' }),
    )
  })

  it('投影失败时刷新 Task、记录错误且不推进订阅水位', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    taskStoreMock.applyEvent.mockImplementationOnce(() => {
      throw new Error('invalid canonical event')
    })

    handleTaskEvent({ ...baseEvent, id: 12, type: 'agents_updated', changes: [] })

    expect(setTaskStoreState).toHaveBeenCalledWith({
      error: 'Task 事件投影失败：invalid canonical event',
      errorDetail: 'invalid canonical event',
    })
    expect(taskStoreMock.loadTask).toHaveBeenCalledWith('task-1')
    expect(updateTaskLastEventId).not.toHaveBeenCalled()
  })

  it('投影成功后推进订阅水位', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')

    handleTaskEvent({ ...baseEvent, id: 13, type: 'comment', content: 'ok' })

    expect(updateTaskLastEventId).toHaveBeenCalledWith('task-1', 13)
  })

  it('task_closed → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ ...baseEvent, type: 'task_closed' })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_closed' }),
    )
  })

  it('task_reopened → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ ...baseEvent, type: 'task_reopened' })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_reopened' }),
    )
  })

  it('comment → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ ...baseEvent, type: 'comment', content: 'hi' })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'comment', content: 'hi' }),
    )
  })

  it('workflow_action → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflow_action: 'accept',
      old_stage: 'acceptance',
      new_stage: 'done',
      content: '验收通过',
    })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'workflow_action', workflow_action: 'accept' }),
    )
  })

  it('tasks_linked → applyEvent', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    handleTaskEvent({ ...baseEvent, type: 'tasks_linked', related_task_id: 'task-2' })
    expect(taskStoreMock.applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'tasks_linked' }),
    )
  })

  it('缺失 task_id 字段时跳过但不抛错', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    expect(() => handleTaskEvent({ id: 1, type: 'comment', content: 'x' } as never)).not.toThrow()
    expect(taskStoreMock.applyEvent).not.toHaveBeenCalled()
  })

  it('未知事件类型仍转发到 applyEvent（状态机会忽略），不打断', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    expect(() => handleTaskEvent({ type: 'something.unknown', task_id: 'task-1' })).not.toThrow()
    // 转发到 applyEvent，状态机内 default 分支静默 noop
    expect(taskStoreMock.applyEvent).toHaveBeenCalledTimes(1)
  })

  it('event 不是对象时安全返回', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    expect(() => handleTaskEvent(null as never)).not.toThrow()
    expect(() => handleTaskEvent('string' as never)).not.toThrow()
  })

  it('event 没有 type 字段时安全返回', async () => {
    const { handleTaskEvent } = await import('@/services/task-events.js')
    expect(() => handleTaskEvent({ task_id: 'task-1' } as never)).not.toThrow()
  })
})

describe('initTaskEvents / cleanupTaskEvents', () => {
  it('注册回调并返回取消订阅函数', async () => {
    const { initTaskEvents, cleanupTaskEvents } = await import('@/services/task-events.js')
    const unsub = vi.fn()
    const onTaskEvent = vi.fn(() => unsub)
    initTaskEvents({ onTaskEvent })

    expect(onTaskEvent).toHaveBeenCalledTimes(1)
    expect(onTaskEvent.mock.calls[0][0]).toBeTypeOf('function')

    cleanupTaskEvents()
    expect(unsub).toHaveBeenCalledTimes(1)
  })

  it('重复 init 会清理上一次的监听器', async () => {
    const { initTaskEvents } = await import('@/services/task-events.js')
    const unsub1 = vi.fn()
    const unsub2 = vi.fn()
    initTaskEvents({ onTaskEvent: () => unsub1 })
    initTaskEvents({ onTaskEvent: () => unsub2 })

    expect(unsub1).toHaveBeenCalledTimes(1)
    expect(unsub2).not.toHaveBeenCalled()
  })

  it('cleanupTaskEvents 幂等', async () => {
    const { cleanupTaskEvents } = await import('@/services/task-events.js')
    expect(() => {
      cleanupTaskEvents()
      cleanupTaskEvents()
    }).not.toThrow()
  })
})
