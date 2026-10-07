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

const statusCapture = vi.hoisted(() => ({ cb: null as ((status: string) => void) | null }))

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
      onStatus: vi.fn((cb: (status: string) => void) => {
        statusCapture.cb = cb
        return () => {}
      }),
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
    statusCapture.cb = null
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

  it('已连接时网络恢复调用 reconnectNow(online)（强制换代）', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')

    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    statusCapture.cb?.('connected')
    ;(getClient() as unknown as { status: string }).status = 'connected'

    await callbacks.onNetworkRecovery()

    expect(mockReconnectNow).toHaveBeenCalledWith('online')
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('未连接且曾经连接过时，网络可用事件调用 connect 取消失效退避', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    statusCapture.cb?.('connected')
    const client = getClient() as unknown as { status: string }
    client.status = 'reconnecting'

    await callbacks.onNetworkAvailable()

    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockReconnectNow).not.toHaveBeenCalled()
  })

  it('已连接时网络可用重复事件不换代（避免重连风暴）', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    statusCapture.cb?.('connected')
    ;(getClient() as unknown as { status: string }).status = 'connected'

    await callbacks.onNetworkAvailable()

    expect(mockConnect).not.toHaveBeenCalled()
    expect(mockReconnectNow).not.toHaveBeenCalled()
  })

  it('false→true 且未连接时只 connect、不换代', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    statusCapture.cb?.('connected')
    ;(getClient() as unknown as { status: string }).status = 'reconnecting'

    // native 路径下 app-lifecycle 会先 available 再 recovery，两者都不得换代
    await callbacks.onNetworkAvailable()
    await callbacks.onNetworkRecovery()

    expect(mockConnect).toHaveBeenCalled()
    expect(mockReconnectNow).not.toHaveBeenCalled()
  })

  it('从未连接过时网络可用事件不发起连接（登录页/无凭据）', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    const client = getClient() as unknown as { status: string }
    client.status = 'reconnecting'

    await callbacks.onNetworkAvailable()

    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('从未连接过时 genuine 恢复也不发起连接（登录页/无凭据，避免重试循环）', async () => {
    const { initClient, getClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    ;(getClient() as unknown as { status: string }).status = 'reconnecting'

    // web online 兜底路径只触发 recovery，不经 available
    await callbacks.onNetworkRecovery()

    expect(mockConnect).not.toHaveBeenCalled()
    expect(mockReconnectNow).not.toHaveBeenCalled()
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
    const { initClient, getClient } = await import('@/services/agent-client.js')

    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]
    statusCapture.cb?.('connected')
    ;(getClient() as unknown as { status: string }).status = 'connected'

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

  it('连接状态变化写一行 [connection] 诊断日志', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const { initClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')

    statusCapture.cb?.('connecting')
    statusCapture.cb?.('connected')

    expect(info).toHaveBeenCalledWith('[connection] connecting')
    expect(info).toHaveBeenCalledWith('[connection] connected')
  })

  it('网络可用降为 debug、恢复保留 info 诊断日志', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const { initClient } = await import('@/services/agent-client.js')
    initClient('localhost:9999')
    const callbacks = mockInitAppLifecycle.mock.calls[0][0]

    await callbacks.onNetworkAvailable()
    await callbacks.onNetworkRecovery()

    expect(debug).toHaveBeenCalledWith('[lifecycle] networkStatusChange available')
    expect(info).not.toHaveBeenCalledWith('[lifecycle] networkStatusChange available')
    expect(info).toHaveBeenCalledWith('[lifecycle] networkStatusChange recovered')
  })
})
