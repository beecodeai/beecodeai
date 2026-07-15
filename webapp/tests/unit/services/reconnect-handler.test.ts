/**
 * reconnect-handler 单元测试
 *
 * 验证 WS 从非 connected 状态变为 connected 时（重连），自动重新订阅
 * 所有 task/session，并拉取快照发现断联期间新建的资源。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionStatus } from '@/lib/sdk/index.js'

// ─── Mocks ───────────────────────────────────────────────────────────────

const subscriptionRegistryMock = {
  getTaskSubscriptions: vi.fn(() => [] as { taskId: string; lastEventId: number }[]),
  getSessionSubscriptions: vi.fn(() => [] as string[]),
  hasTask: vi.fn(() => false),
  hasSession: vi.fn(() => false),
  registerTask: vi.fn(),
  registerSession: vi.fn(),
  unregisterTask: vi.fn(),
  unregisterSession: vi.fn(),
  updateTaskLastEventId: vi.fn(),
  clear: vi.fn(),
}

const taskStoreMock = {
  tasks: {} as Record<string, unknown>,
  fetchTasks: vi.fn().mockResolvedValue(undefined),
  setEventLogs: vi.fn(),
}

const sessionStoreMock = {
  fetchAllSessions: vi.fn().mockResolvedValue(undefined),
  getAllActiveSessions: vi.fn(() => [] as { id: string }[]),
  setMessages: vi.fn(),
  buildTurns: vi.fn(),
  messages: {} as Record<string, unknown[]>,
  lastSeq: {} as Record<string, number>,
  setLastSeq: vi.fn(),
}

const clientMock = {
  subscribeTask: vi.fn().mockResolvedValue({ firstAvailableEventId: 0 }),
  unsubscribeTask: vi.fn().mockResolvedValue(undefined),
  subscribeSession: vi.fn().mockResolvedValue({ firstAvailableSeq: 0, status: 'idle' }),
  task: {
    getEvents: vi.fn().mockResolvedValue([]),
  },
  session: {
    getMessages: vi.fn().mockResolvedValue({ messages: [] }),
  },
}

let _statusCallback: ((status: ConnectionStatus) => void) | null = null

const clientWithStatus = {
  onStatus: vi.fn((cb: (status: ConnectionStatus) => void) => {
    _statusCallback = cb
    return () => {
      _statusCallback = null
    }
  }),
}

vi.mock('@/services/subscription-registry.js', () => ({
  subscriptionRegistry: subscriptionRegistryMock,
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => clientMock,
}))

vi.mock('@/services/task-store.js', () => ({
  useTaskStore: {
    getState: () => taskStoreMock,
  },
}))

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => sessionStoreMock,
  },
}))

// ─── Helpers ─────────────────────────────────────────────────────────────

function emitStatus(status: ConnectionStatus): void {
  if (_statusCallback) _statusCallback(status)
}

async function flush(): Promise<void> {
  // 等所有 Promise 微任务 + setTimeout(0) 完成
  await new Promise((r) => setTimeout(r, 0))
}

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  _statusCallback = null
  subscriptionRegistryMock.getTaskSubscriptions.mockReturnValue([])
  subscriptionRegistryMock.getSessionSubscriptions.mockReturnValue([])
  subscriptionRegistryMock.hasTask.mockReturnValue(false)
  subscriptionRegistryMock.hasSession.mockReturnValue(false)
  taskStoreMock.tasks = {}
  sessionStoreMock.getAllActiveSessions.mockReturnValue([])
  clientMock.subscribeTask.mockResolvedValue({ firstAvailableEventId: 0 })
  clientMock.unsubscribeTask.mockResolvedValue(undefined)
  clientMock.task.getEvents.mockResolvedValue([])
  clientMock.session.getMessages.mockResolvedValue({ messages: [] })
  // subscribeSession 返回一个最小的 async generator-like 对象
  clientMock.subscribeSession.mockImplementation(() => ({
    next: () => Promise.resolve({ done: true, value: undefined }),
  }))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('ReconnectHandler', () => {
  it('首次连接不触发 resubscribe', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(clientWithStatus)

    emitStatus('connecting')
    emitStatus('connected')
    await flush()

    expect(clientMock.subscribeTask).not.toHaveBeenCalled()
    expect(clientMock.subscribeSession).not.toHaveBeenCalled()
  })

  it('重连（disconnected → connected）触发 resubscribe', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(clientWithStatus)

    // 首次连接
    emitStatus('connected')
    await flush()
    expect(clientMock.subscribeTask).not.toHaveBeenCalled()

    // 断连
    emitStatus('disconnected')
    await flush()

    // 重连
    emitStatus('reconnecting')
    emitStatus('connected')
    await flush()

    // resubscribeAll 被触发，但 registry 为空所以只调 fetch 快照
    expect(taskStoreMock.fetchTasks).toHaveBeenCalledTimes(1)
    expect(sessionStoreMock.fetchAllSessions).toHaveBeenCalledTimes(1)
  })

  it('重连时重新订阅已注册的 task 和 session', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    subscriptionRegistryMock.getTaskSubscriptions.mockReturnValue([
      { taskId: 'task-1', lastEventId: 100 },
    ])
    subscriptionRegistryMock.getSessionSubscriptions.mockReturnValue(['session-1'])

    initReconnectHandler(clientWithStatus)

    emitStatus('connected')
    await flush()
    emitStatus('disconnected')
    emitStatus('connected')
    await flush()

    expect(clientMock.subscribeTask).toHaveBeenCalledWith('task-1', {
      lastEventId: 100,
    })
    expect(clientMock.subscribeSession).toHaveBeenCalledWith('session-1', {
      lastSeq: 0,
    })
  })

  it('重连时发现新 task 并自动订阅', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    taskStoreMock.tasks = { 'task-new': {} }
    subscriptionRegistryMock.hasTask.mockImplementation((id: string) => id !== 'task-new')
    clientMock.task.getEvents.mockResolvedValue([{ id: 5 }])

    initReconnectHandler(clientWithStatus)
    emitStatus('connected')
    await flush()
    emitStatus('disconnected')
    emitStatus('connected')
    await flush()

    expect(clientMock.task.getEvents).toHaveBeenCalledWith({
      task_id: 'task-new',
    })
    expect(taskStoreMock.setEventLogs).toHaveBeenCalledWith('task-new', [{ id: 5 }])
    expect(clientMock.subscribeTask).toHaveBeenCalledWith('task-new', {
      lastEventId: 5,
    })
    expect(subscriptionRegistryMock.registerTask).toHaveBeenCalledWith('task-new', 5)
  })

  it('重连时退订断联期间由 open 变 closed 的已注册 task', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    // 模拟：task 在 registry 中（断开前 open + 已订阅），但 fetchTasks 返回 closed
    subscriptionRegistryMock.getTaskSubscriptions.mockReturnValue([
      { taskId: 'task-closed-during-disconnect', lastEventId: 100 },
    ])
    // fetchTasks 快照中该 task 是 closed
    taskStoreMock.tasks = {
      'task-closed-during-disconnect': { status: 'closed' },
    }
    // hasTask 对 registry 中的 task 返回 true
    subscriptionRegistryMock.hasTask.mockImplementation(
      (id: string) => id === 'task-closed-during-disconnect',
    )

    initReconnectHandler(clientWithStatus)
    emitStatus('connected')
    await flush()
    emitStatus('disconnected')
    emitStatus('connected')
    await flush()

    // 退订被调用
    expect(clientMock.unsubscribeTask).toHaveBeenCalledWith('task-closed-during-disconnect')
    expect(subscriptionRegistryMock.unregisterTask).toHaveBeenCalledWith(
      'task-closed-during-disconnect',
    )
  })

  it('重连时不自动订阅 registry 外的 session（页面级按需管理）', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    sessionStoreMock.getAllActiveSessions.mockReturnValue([{ id: 'session-new' }])
    subscriptionRegistryMock.hasSession.mockImplementation((id: string) => id !== 'session-new')
    clientMock.session.getMessages.mockResolvedValue({
      messages: [{ id: 'm1' }],
    })

    initReconnectHandler(clientWithStatus)
    emitStatus('connected')
    await flush()
    emitStatus('disconnected')
    emitStatus('connected')
    await flush()

    // session 订阅改为页面级管理，不再在重连时自动订阅新 session
    expect(clientMock.session.getMessages).not.toHaveBeenCalledWith({
      sessionId: 'session-new',
    })
    expect(clientMock.subscribeSession).not.toHaveBeenCalledWith('session-new')
    expect(subscriptionRegistryMock.registerSession).not.toHaveBeenCalledWith('session-new')
  })

  it('cleanup 后不再响应 status 变化', async () => {
    const { initReconnectHandler, cleanupReconnectHandler } = await import(
      '@/services/reconnect-handler.js'
    )
    initReconnectHandler(clientWithStatus)
    emitStatus('connected')
    await flush()

    cleanupReconnectHandler()
    expect(_statusCallback).toBeNull()

    emitStatus('disconnected')
    emitStatus('connected')
    await flush()

    expect(taskStoreMock.fetchTasks).not.toHaveBeenCalled()
  })

  it('reinit 后状态重置，首次连接仍不触发', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    // 第一次生命周期：连接 → 断开 → 重连
    initReconnectHandler(clientWithStatus)
    emitStatus('connected')
    await flush()
    emitStatus('disconnected')
    emitStatus('connected')
    await flush()
    expect(taskStoreMock.fetchTasks).toHaveBeenCalledTimes(1)

    // 重新初始化（模拟 disconnect 后再次 initClient）
    initReconnectHandler(clientWithStatus)
    emitStatus('connected')
    await flush()
    // 首次连接不应再次触发 resubscribe
    expect(taskStoreMock.fetchTasks).toHaveBeenCalledTimes(1)
  })
})
