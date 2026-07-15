/**
 * global-events 单元测试 (v4.3 三类事件模型)
 *
 * 验证 daemon 推送的 global-event 帧分发逻辑：
 * - task.created → taskStore.addTaskFromApi + 立即 subscribe-task + 拉 events
 * - task.updated → taskStore.addTaskFromApi（快照覆盖，不写 eventLogs）
 * - session.created → sessionStore.addSessionFromApi（订阅由页面级管理）
 * - session.updated → sessionStore.updateSessionFromApi + status 变终态时 unsubscribe-session
 * - 未知事件类型不打断（default 分支）
 * - 缺失必要字段不打断（warn 后跳过）
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── Mock stores ─────────────────────────────────────────────────────────

const sessionStoreMock = {
  addSessionFromApi: vi.fn(),
  updateSessionFromApi: vi.fn(),
  setMessages: vi.fn(),
  getAllActiveSessions: vi.fn(() => []),
}

const taskStoreMock = {
  tasks: {} as Record<string, unknown>,
  addTaskFromApi: vi.fn(),
  setEventLogs: vi.fn(),
}

const subscriptionRegistryMock = {
  hasTask: vi.fn(() => false),
  registerTask: vi.fn(),
  unregisterTask: vi.fn(),
  unregisterSession: vi.fn(),
}

// mock getClient 返回模拟 client
const clientMock = {
  subscribeTask: vi.fn().mockResolvedValue({ firstAvailableEventId: 0 }),
  unsubscribeTask: vi.fn().mockResolvedValue(undefined),
  task: {
    getEvents: vi.fn().mockResolvedValue([]),
  },
  session: {
    getMessages: vi.fn().mockResolvedValue({ messages: [] }),
  },
  subscribeSession: vi.fn(),
  unsubscribeSession: vi.fn().mockResolvedValue(undefined),
  onEvent: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
  status: 'connected' as const,
}

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => sessionStoreMock,
  },
  isTerminalSessionStatus: (status: string) => status === 'ended' || status === 'failed',
  isActiveSessionStatus: (status: string) =>
    status === 'preparing' ||
    status === 'opening' ||
    status === 'idle' ||
    status === 'turn-running' ||
    status === 'closing',
}))

vi.mock('@/services/task-store.js', () => ({
  useTaskStore: {
    getState: () => taskStoreMock,
  },
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => clientMock,
}))

vi.mock('@/services/subscription-registry.js', () => ({
  subscriptionRegistry: subscriptionRegistryMock,
}))

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(() => {
  sessionStoreMock.addSessionFromApi.mockClear()
  sessionStoreMock.updateSessionFromApi.mockClear()
  sessionStoreMock.setMessages.mockClear()
  sessionStoreMock.getAllActiveSessions.mockClear()
  sessionStoreMock.getAllActiveSessions.mockReturnValue([])
  taskStoreMock.tasks = {}
  taskStoreMock.addTaskFromApi.mockClear()
  taskStoreMock.setEventLogs.mockClear()
  subscriptionRegistryMock.hasTask.mockClear()
  subscriptionRegistryMock.hasTask.mockReturnValue(false)
  subscriptionRegistryMock.registerTask.mockClear()
  subscriptionRegistryMock.unregisterTask.mockClear()
  subscriptionRegistryMock.unregisterSession.mockClear()
  clientMock.subscribeTask.mockClear()
  clientMock.subscribeTask.mockResolvedValue({ firstAvailableEventId: 0 })
  clientMock.unsubscribeTask.mockClear()
  clientMock.unsubscribeTask.mockResolvedValue(undefined)
  clientMock.task.getEvents.mockClear()
  clientMock.task.getEvents.mockResolvedValue([])
  clientMock.session.getMessages.mockClear()
  clientMock.session.getMessages.mockResolvedValue({ messages: [] })
  clientMock.unsubscribeSession.mockClear()
  // 抑制 console.debug / warn 噪声
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('handleGlobalEvent', () => {
  it('task.created → addTaskFromApi + subscribe-task + getEvents', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const task = {
      id: 'task-1',
      num: 1,
      repo_id: 'repo-1',
      title: 'fix bug',
      status: 'open' as const,
      agent_ids: [],
      last_event_id: null,
      parent_id: null,
      related_ids: [],
      created_at: 1,
      updated_at: 1,
      closed_at: null,
    }
    handleGlobalEvent({ type: 'task.created', task })
    // 等微任务
    await new Promise((r) => setTimeout(r, 0))

    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledTimes(1)
    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledWith(task)
    // events 为空时 lastEventId=0，subscribe 拉全量
    expect(clientMock.subscribeTask).toHaveBeenCalledWith('task-1', { lastEventId: 0 })
    expect(clientMock.task.getEvents).toHaveBeenCalledWith({ task_id: 'task-1' })
  })

  it('task.created 缺 task 字段时跳过但不抛错', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    expect(() => handleGlobalEvent({ type: 'task.created' } as never)).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(taskStoreMock.addTaskFromApi).not.toHaveBeenCalled()
  })

  // ─── task.updated ───────────────────────────────────────────────────

  it('task.updated → addTaskFromApi 快照覆盖，非 closed→open 不触发 subscribe', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const task = {
      id: 'task-2',
      num: 2,
      repo_id: 'repo-2',
      title: 'updated title',
      description: 'updated desc',
      status: 'open' as const,
      agent_ids: [],
      last_event_id: 5,
      parent_id: null,
      related_ids: [],
      created_at: 1,
      updated_at: 100,
      closed_at: null,
    }
    // task 不在 store 中 → wasClosed=false，不触发 subscribe
    handleGlobalEvent({ type: 'task.updated', task })
    await new Promise((r) => setTimeout(r, 0))

    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledTimes(1)
    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledWith(task)
    // 非 reopen → 不触发 subscribe-task / getEvents / setEventLogs
    expect(clientMock.subscribeTask).not.toHaveBeenCalled()
    expect(clientMock.task.getEvents).not.toHaveBeenCalled()
    expect(taskStoreMock.setEventLogs).not.toHaveBeenCalled()
  })

  it('task.updated closed→open 触发自动订阅（reopen）', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    // 先在 store 中写入 closed 状态
    taskStoreMock.tasks['task-reopened'] = { status: 'closed' }
    const task = {
      id: 'task-reopened',
      num: 1,
      repo_id: 'repo-1',
      title: 'reopened',
      description: '',
      status: 'open' as const,
      agent_ids: [],
      last_event_id: null,
      parent_id: null,
      related_ids: [],
      created_at: 1,
      updated_at: 100,
      closed_at: null,
    }
    handleGlobalEvent({ type: 'task.updated', task })
    await new Promise((r) => setTimeout(r, 0))

    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledWith(task)
    // reopen 触发自动订阅
    expect(clientMock.subscribeTask).toHaveBeenCalledWith('task-reopened', {
      lastEventId: 0,
    })
    expect(clientMock.task.getEvents).toHaveBeenCalledWith({
      task_id: 'task-reopened',
    })
    expect(taskStoreMock.setEventLogs).toHaveBeenCalled()
  })

  it('task.updated closed→open 已订阅时跳过（防重复）', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    subscriptionRegistryMock.hasTask.mockReturnValue(true)
    taskStoreMock.tasks['task-already-sub'] = { status: 'closed' }
    const task = {
      id: 'task-already-sub',
      num: 1,
      repo_id: 'repo-1',
      title: 'reopened but already subscribed',
      description: '',
      status: 'open' as const,
      agent_ids: [],
      last_event_id: null,
      parent_id: null,
      related_ids: [],
      created_at: 1,
      updated_at: 100,
      closed_at: null,
    }
    handleGlobalEvent({ type: 'task.updated', task })
    await new Promise((r) => setTimeout(r, 0))

    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledWith(task)
    // 已在 registry → 不重复订阅
    expect(clientMock.subscribeTask).not.toHaveBeenCalled()
    expect(clientMock.task.getEvents).not.toHaveBeenCalled()
  })

  it('task.updated open→closed 触发退订', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    // store 中任务当前是 open
    taskStoreMock.tasks['task-to-close'] = { status: 'open' }
    subscriptionRegistryMock.hasTask.mockReturnValue(true)
    const task = {
      id: 'task-to-close',
      num: 1,
      repo_id: 'repo-1',
      title: 'closing',
      description: '',
      status: 'closed' as const,
      agent_ids: [],
      last_event_id: null,
      parent_id: null,
      related_ids: [],
      created_at: 1,
      updated_at: 100,
      closed_at: 100,
    }
    handleGlobalEvent({ type: 'task.updated', task })
    await new Promise((r) => setTimeout(r, 0))

    expect(taskStoreMock.addTaskFromApi).toHaveBeenCalledWith(task)
    expect(clientMock.unsubscribeTask).toHaveBeenCalledWith('task-to-close')
    expect(subscriptionRegistryMock.unregisterTask).toHaveBeenCalledWith('task-to-close')
  })

  it('task.updated 缺 task 字段时跳过但不抛错', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    expect(() => handleGlobalEvent({ type: 'task.updated' } as never)).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(taskStoreMock.addTaskFromApi).not.toHaveBeenCalled()
  })

  it('session.created → 只加入 sessionStore，不再自动订阅', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const session = {
      id: 'sess-1',
      task_id: 'task-1',
      agent_id: 'agent-1',
      workdir: '/tmp',
      status: 'preparing' as const,
      created_at: 1,
      ended_at: null,
    }
    handleGlobalEvent({ type: 'session.created', session })
    await new Promise((r) => setTimeout(r, 0))

    expect(sessionStoreMock.addSessionFromApi).toHaveBeenCalledTimes(1)
    expect(sessionStoreMock.addSessionFromApi).toHaveBeenCalledWith(session)
    // 订阅改为页面级管理，不再 auto-subscribe
    expect(clientMock.session.getMessages).not.toHaveBeenCalled()
    expect(clientMock.subscribeSession).not.toHaveBeenCalled()
  })

  it('session.created 缺 session 字段时跳过但不抛错', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    expect(() => handleGlobalEvent({ type: 'session.created' } as never)).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(sessionStoreMock.addSessionFromApi).not.toHaveBeenCalled()
  })

  it('session.updated idle → updateSessionFromApi（不 unsubscribe）', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const session = {
      id: 'sess-2',
      task_id: 'task-2',
      agent_id: 'agent-2',
      workdir: '/tmp',
      status: 'idle' as const,
      created_at: 1,
      ended_at: null,
    }
    handleGlobalEvent({ type: 'session.updated', session })
    await new Promise((r) => setTimeout(r, 0))

    expect(sessionStoreMock.updateSessionFromApi).toHaveBeenCalledWith(session)
    expect(clientMock.unsubscribeSession).not.toHaveBeenCalled()
  })

  it('session.updated ended → updateSessionFromApi + unsubscribe', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const session = {
      id: 'sess-3',
      task_id: 'task-3',
      agent_id: 'agent-3',
      workdir: '/tmp',
      status: 'ended' as const,
      created_at: 1,
      ended_at: 100,
    }
    handleGlobalEvent({ type: 'session.updated', session })
    await new Promise((r) => setTimeout(r, 0))

    expect(sessionStoreMock.updateSessionFromApi).toHaveBeenCalledWith(session)
    expect(clientMock.unsubscribeSession).toHaveBeenCalledWith('sess-3')
  })

  it('session.updated failed → unsubscribe', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const session = {
      id: 'sess-4',
      task_id: 'task-4',
      agent_id: 'agent-4',
      workdir: '/tmp',
      status: 'failed' as const,
      created_at: 1,
      ended_at: 100,
    }
    handleGlobalEvent({ type: 'session.updated', session })
    await new Promise((r) => setTimeout(r, 0))
    expect(clientMock.unsubscribeSession).toHaveBeenCalledWith('sess-4')
  })

  it('session.updated preparing → updateSessionFromApi（不 unsubscribe）', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    const session = {
      id: 'sess-5',
      task_id: 'task-5',
      agent_id: 'agent-5',
      workdir: '/tmp',
      status: 'preparing' as const,
      created_at: 1,
      ended_at: null,
    }
    handleGlobalEvent({ type: 'session.updated', session })
    await new Promise((r) => setTimeout(r, 0))
    expect(sessionStoreMock.updateSessionFromApi).toHaveBeenCalledWith(session)
    expect(clientMock.unsubscribeSession).not.toHaveBeenCalled()
  })

  it('未知事件类型走 default 分支，不打断', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    expect(() => handleGlobalEvent({ type: 'something.unknown' } as never)).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(taskStoreMock.addTaskFromApi).not.toHaveBeenCalled()
    expect(sessionStoreMock.addSessionFromApi).not.toHaveBeenCalled()
    expect(sessionStoreMock.updateSessionFromApi).not.toHaveBeenCalled()
  })

  it('event 不是对象时安全返回', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    expect(() => handleGlobalEvent(null as never)).not.toThrow()
    expect(() => handleGlobalEvent('string' as never)).not.toThrow()
  })

  it('event 没有 type 字段时安全返回', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    expect(() => handleGlobalEvent({ foo: 'bar' } as never)).not.toThrow()
  })
})

describe('initGlobalEvents / cleanupGlobalEvents', () => {
  it('注册回调并返回取消订阅函数', async () => {
    const { initGlobalEvents, cleanupGlobalEvents } = await import('@/services/global-events.js')
    const unsub = vi.fn()
    const onGlobalEvent = vi.fn(() => unsub)
    initGlobalEvents({ onGlobalEvent })

    expect(onGlobalEvent).toHaveBeenCalledTimes(1)
    expect(onGlobalEvent.mock.calls[0][0]).toBeTypeOf('function')

    cleanupGlobalEvents()
    expect(unsub).toHaveBeenCalledTimes(1)
  })

  it('重复 init 会清理上一次的监听器', async () => {
    const { initGlobalEvents } = await import('@/services/global-events.js')
    const unsub1 = vi.fn()
    const unsub2 = vi.fn()
    initGlobalEvents({ onGlobalEvent: () => unsub1 })
    initGlobalEvents({ onGlobalEvent: () => unsub2 })

    expect(unsub1).toHaveBeenCalledTimes(1)
    expect(unsub2).not.toHaveBeenCalled()
  })

  it('cleanupGlobalEvents 幂等', async () => {
    const { cleanupGlobalEvents } = await import('@/services/global-events.js')
    expect(() => {
      cleanupGlobalEvents()
      cleanupGlobalEvents()
    }).not.toThrow()
  })
})
