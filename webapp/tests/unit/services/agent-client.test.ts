/**
 * Agent Client 单元测试
 *
 * 测试意图：验证 agent-client 在网络恢复时的行为：
 * - 网络恢复时调用 resetReconnect()
 * - 网络恢复时调用 forceReconnect() 绕过 _connecting 守卫
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock SdkClient
const mockResetReconnect = vi.fn()
const mockConnect = vi.fn()
const mockClose = vi.fn()

vi.mock('@/lib/sdk/client', () => ({
  createClient: vi.fn(() => {
    let _status = 'disconnected'
    return {
      resetReconnect: mockResetReconnect,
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
    mockResetReconnect.mockClear()
    mockConnect.mockClear()
    mockClose.mockClear()
    mockInitAppLifecycle.mockClear()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockResolvedValue(undefined)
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

  it('网络恢复时调用 resetReconnect', async () => {
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    // 获取 onNetworkRecovery 回调
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    // 模拟网络恢复
    await callbacks.onNetworkRecovery()

    expect(mockResetReconnect).toHaveBeenCalled()
  })

  it('网络恢复时调用 forceReconnect 绕过 _connecting 守卫', async () => {
    const { initClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    // 获取 onNetworkRecovery 回调
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    // 模拟网络恢复
    await callbacks.onNetworkRecovery()

    // 应该调用 connect（因为 status 是 disconnected）
    expect(mockConnect).toHaveBeenCalled()
  })

  it('onForeground + onNetworkRecovery 并发触发时 connect 只调用一次', async () => {
    // Bug #5: forceReconnect 竞态 — 两个回调并发触发导致两个 WebSocket 连接
    const { initClient, getClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')
    // 设置为 connected 状态，让两个 forceReconnect 都走 close+connect 路径
    const client = getClient()
    if (client) (client as any).status = 'connected'

    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    // 并发触发两个回调（模拟 App 从后台恢复 + 网络恢复同时发生）
    mockConnect.mockClear()
    mockClose.mockClear()
    await Promise.all([callbacks.onForeground(), callbacks.onNetworkRecovery()])

    // _reconnecting guard 保证 connect 只调用一次
    expect(mockConnect).toHaveBeenCalledTimes(1)
    // close 也至多一次（第一次 close 后 status 变为非 connected）
  })

  it('网络恢复时如果已连接，先断开再重连', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    // 设置 status 为 connected
    const client = getClient()
    if (client) {
      ;(client as any).status = 'connected'
    }

    // 获取 onNetworkRecovery 回调
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    // 模拟网络恢复
    await callbacks.onNetworkRecovery()

    // 应该先调用 close，再调用 connect
    expect(mockClose).toHaveBeenCalled()
    expect(mockConnect).toHaveBeenCalled()
  })
})
