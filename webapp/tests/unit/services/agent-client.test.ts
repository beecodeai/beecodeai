/**
 * Agent Client 单元测试
 *
 * 测试意图：验证 agent-client 在网络恢复时的行为：
 * - 前台恢复和网络恢复直接委托 SdkClient.reconnectNow()
 * - agent-client 不维护第二套连接 Promise 或重连锁
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock SdkClient
const mockConnect = vi.fn()
const mockClose = vi.fn()
const mockReconnectNow = vi.fn()

vi.mock('@/lib/sdk/client', () => ({
  createClient: vi.fn(() => {
    let _status = 'disconnected'
    return {
      reconnectNow: mockReconnectNow,
      connect: mockConnect,
      close: mockClose,
      get status() {
        return _status
      },
      set status(s: string) {
        _status = s
      },
      onStatus: vi.fn(),
      onTaskEvent: vi.fn(),
      onEvent: vi.fn(),
      onGlobalEvent: vi.fn(),
    }
  }),
}))

// Mock app-lifecycle
const mockInitAppLifecycle = vi.fn().mockResolvedValue(undefined)
vi.mock('@/services/app-lifecycle', () => ({
  initAppLifecycle: mockInitAppLifecycle,
}))

// Mock other services
vi.mock('@/services/global-events', () => ({
  initGlobalEvents: vi.fn(),
  cleanupGlobalEvents: vi.fn(),
}))

vi.mock('@/services/task-events', () => ({
  initTaskEvents: vi.fn(),
  cleanupTaskEvents: vi.fn(),
}))

vi.mock('@/services/session-events', () => ({
  initSessionEvents: vi.fn(),
  cleanupSessionEvents: vi.fn(),
}))

vi.mock('@/services/reconnect-handler', () => ({
  initReconnectHandler: vi.fn(),
  cleanupReconnectHandler: vi.fn(),
}))

describe('AgentClient — 网络恢复', () => {
  beforeEach(() => {
    vi.resetModules()
    mockConnect.mockClear()
    mockClose.mockClear()
    mockReconnectNow.mockClear()
    mockInitAppLifecycle.mockClear()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockResolvedValue(undefined)
    mockReconnectNow.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('initClient 注册 onNetworkRecovery 回调', async () => {
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    expect(mockInitAppLifecycle).toHaveBeenCalled()
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    expect(callbacks.onNetworkRecovery).toBeDefined()
  })

  it('网络恢复时调用 reconnectNow(online)', async () => {
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    // 获取 onNetworkRecovery 回调
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    // 模拟网络恢复
    await callbacks.onNetworkRecovery()

    expect(mockReconnectNow).toHaveBeenCalledWith('online')
  })

  it('前台恢复时调用 reconnectNow(foreground)', async () => {
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    // 获取 onForeground 回调
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    await callbacks.onForeground()

    expect(mockReconnectNow).toHaveBeenCalledWith('foreground')
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('前台和网络事件只委托 transport，不在 service 层 close/connect', async () => {
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    await Promise.all([callbacks.onForeground(), callbacks.onNetworkRecovery()])

    expect(mockReconnectNow).toHaveBeenCalledTimes(2)
    expect(mockClose).not.toHaveBeenCalled()
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('生命周期监听首次注册失败后再次 initClient 会重试', async () => {
    mockInitAppLifecycle
      .mockRejectedValueOnce(new Error('plugin unavailable'))
      .mockResolvedValueOnce(undefined)
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')
    await Promise.resolve()
    await Promise.resolve()
    initClient('localhost:9999')

    expect(mockInitAppLifecycle).toHaveBeenCalledTimes(2)
  })
})
