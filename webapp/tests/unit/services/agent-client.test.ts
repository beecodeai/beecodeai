/**
 * Agent Client 单元测试
 *
 * 测试意图：验证 agent-client 在网络恢复时的行为：
 * - 前台恢复和网络恢复直接委托 SdkClient.reconnectNow()
 * - agent-client 不维护第二套连接 Promise 或重连锁
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockInitGlobalEvents = vi.fn()
const mockInitSessionEvents = vi.fn()
const mockInitReconnectHandler = vi.fn()

// Mock SdkClient
const mockConnect = vi.fn()
const mockClose = vi.fn()
const mockReconnectNow = vi.fn()
const mockAuthMe = vi.fn()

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
      onEvent: vi.fn(),
      onGlobalEvent: vi.fn(),
      auth: { me: mockAuthMe },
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
  initGlobalEvents: mockInitGlobalEvents,
  cleanupGlobalEvents: vi.fn(),
}))

vi.mock('@/services/session-events', () => ({
  initSessionEvents: mockInitSessionEvents,
  cleanupSessionEvents: vi.fn(),
}))

vi.mock('@/services/reconnect-handler', () => ({
  initReconnectHandler: mockInitReconnectHandler,
  cleanupReconnectHandler: vi.fn(),
}))

describe('AgentClient — 网络恢复', () => {
  beforeEach(() => {
    vi.resetModules()
    mockConnect.mockClear()
    mockClose.mockClear()
    mockReconnectNow.mockClear()
    mockAuthMe.mockClear()
    mockInitAppLifecycle.mockClear()
    mockInitGlobalEvents.mockClear()
    mockInitSessionEvents.mockClear()
    mockInitReconnectHandler.mockClear()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockResolvedValue(undefined)
    mockReconnectNow.mockResolvedValue(undefined)
    mockAuthMe.mockResolvedValue({})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('initializes global events, Session relay events, and reconnect coordination on the Server client', async () => {
    const { initClient } = await import('@/services/agent-client.js')
    initClient('http://server.test')
    expect(mockInitGlobalEvents).toHaveBeenCalledTimes(1)
    expect(mockInitSessionEvents).toHaveBeenCalledTimes(1)
    expect(mockInitReconnectHandler).toHaveBeenCalledTimes(1)
    const registeredClient = mockInitSessionEvents.mock.calls[0][0]
    expect(mockInitGlobalEvents).toHaveBeenCalledWith(registeredClient)
    expect(mockInitReconnectHandler).toHaveBeenCalledWith(registeredClient)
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

  it('disconnectRealtime closes WS without discarding the HTTP client', async () => {
    const { disconnectRealtime, getClient, initClient } = await import('@/services/agent-client.js')
    initClient('http://server.test')
    const client = getClient()

    await disconnectRealtime()

    expect(mockClose).toHaveBeenCalledOnce()
    expect(getClient()).toBe(client)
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

  it('WS handshake rejection reconciles the current Human session over auth.me', async () => {
    const { createClient } = await import('@/lib/sdk/client.js')
    const { initClient } = await import('@/services/agent-client.js')
    initClient('http://server.test')
    const config = vi.mocked(createClient).mock.calls.at(-1)?.[0]

    config?.onWsHandshakeRejected?.()
    await Promise.resolve()

    expect(mockAuthMe).toHaveBeenCalledOnce()
  })

  it('forwards only Human Session invalidation to the central listener', async () => {
    const { createClient } = await import('@/lib/sdk/client.js')
    const { initClient, onHumanSessionInvalid } = await import('@/services/agent-client.js')
    const listener = vi.fn()
    onHumanSessionInvalid(listener)
    initClient('http://server.test')
    const config = vi.mocked(createClient).mock.calls.at(-1)?.[0]
    const error = { code: 'AccountDisabled', status: 401 }

    config?.onHumanSessionInvalid?.(error as never, 'session-token')

    expect(listener).toHaveBeenCalledWith({
      error,
      client: expect.any(Object),
      credential: 'session-token',
    })
  })

  it('preserves the client identity that produced a late Human Session invalidation', async () => {
    const { createClient } = await import('@/lib/sdk/client.js')
    const { initClient, onHumanSessionInvalid } = await import('@/services/agent-client.js')
    const listener = vi.fn()
    onHumanSessionInvalid(listener)
    initClient('http://server-a.test')
    const firstConfig = vi.mocked(createClient).mock.calls.at(-1)?.[0]
    const firstClient = vi.mocked(createClient).mock.results.at(-1)?.value
    initClient('http://server-b.test')

    firstConfig?.onHumanSessionInvalid?.(
      { code: 'HumanSessionInvalid', status: 401 } as never,
      'old-session-token',
    )

    expect(listener).toHaveBeenCalledWith({
      error: { code: 'HumanSessionInvalid', status: 401 },
      client: firstClient,
      credential: 'old-session-token',
    })
  })
})
