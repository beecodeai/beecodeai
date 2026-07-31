/**
 * App 生命周期监听单元测试
 *
 * 测试意图：验证 app-lifecycle 在不同环境下的行为：
 * - Capacitor 环境：监听 AppState 变化 + online 事件
 * - 纯 Web 环境：监听 visibilitychange 和 online 事件
 * - 网络恢复时触发 onNetworkRecovery 回调
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock Capacitor 环境
const mockIsCapacitor = vi.fn()
vi.mock('@/utils/platform', () => ({
  isCapacitor: mockIsCapacitor,
}))

// Mock Capacitor App 插件
const mockAppAddListener = vi.fn()
const mockListenerHandle = { remove: vi.fn() }
mockAppAddListener.mockResolvedValue(mockListenerHandle)
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: mockAppAddListener,
  },
}))

// Mock Capacitor Network 插件。Android WebView 的 window online 事件在部分
// 真机上不会随 Wi-Fi 恢复触发，因此原生环境必须监听 networkStatusChange。
const mockNetworkAddListener = vi.fn()
const mockNetworkListenerHandle = { remove: vi.fn() }
mockNetworkAddListener.mockResolvedValue(mockNetworkListenerHandle)
vi.mock('@capacitor/network', () => ({
  Network: {
    addListener: mockNetworkAddListener,
  },
}))

// ─── Capacitor 环境测试 ────────────────────────────────────────────────

describe('AppLifecycle — Capacitor 环境', () => {
  let addEventListenerSpy: ReturnType<typeof vi.spyOn>
  let removeEventListenerSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    mockIsCapacitor.mockReturnValue(true)
    addEventListenerSpy = vi.spyOn(window, 'addEventListener')
    removeEventListenerSpy = vi.spyOn(window, 'removeEventListener')
    mockAppAddListener.mockClear()
    mockListenerHandle.remove.mockClear()
    mockNetworkAddListener.mockClear()
    mockNetworkListenerHandle.remove.mockClear()
    vi.resetModules()
  })

  afterEach(() => {
    addEventListenerSpy.mockRestore()
    removeEventListenerSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('注册 appStateChange 监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(mockAppAddListener).toHaveBeenCalledWith('appStateChange', expect.any(Function))
  })

  it('appStateChange 注册同步失败后下一次初始化会重试', async () => {
    mockAppAddListener
      .mockImplementationOnce(() => {
        throw new Error('plugin unavailable')
      })
      .mockResolvedValueOnce(mockListenerHandle)
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await expect(initAppLifecycle(callbacks)).rejects.toThrow('plugin unavailable')
    await initAppLifecycle(callbacks)

    expect(mockAppAddListener).toHaveBeenCalledTimes(2)
  })

  it('注册 online 事件监听器（Capacitor 环境也注册）', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(addEventListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
  })

  it('从后台恢复时触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    // 获取 appStateChange 回调
    const appStateChangeHandler = mockAppAddListener.mock.calls[0][1]

    // 模拟前台→后台→前台
    appStateChangeHandler({ isActive: false })
    appStateChangeHandler({ isActive: true })

    expect(callbacks.onForeground).toHaveBeenCalled()
  })

  it('前台→前台不触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const appStateChangeHandler = mockAppAddListener.mock.calls[0][1]

    // 初始状态是前台（true），再次前台不应触发
    appStateChangeHandler({ isActive: true })

    expect(callbacks.onForeground).not.toHaveBeenCalled()
  })

  it('前台→后台不触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const appStateChangeHandler = mockAppAddListener.mock.calls[0][1]

    // 前台→后台
    appStateChangeHandler({ isActive: false })

    expect(callbacks.onForeground).not.toHaveBeenCalled()
  })

  it('多次前后台切换正确触发回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const appStateChangeHandler = mockAppAddListener.mock.calls[0][1]

    // 前台→后台→前台
    appStateChangeHandler({ isActive: false })
    appStateChangeHandler({ isActive: true })
    expect(callbacks.onForeground).toHaveBeenCalledTimes(1)

    // 再次后台→前台
    appStateChangeHandler({ isActive: false })
    appStateChangeHandler({ isActive: true })
    expect(callbacks.onForeground).toHaveBeenCalledTimes(2)
  })

  it('onForeground 抛错不影响监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = {
      onForeground: vi.fn().mockImplementation(() => {
        throw new Error('test error')
      }),
      onNetworkRecovery: vi.fn(),
    }

    await initAppLifecycle(callbacks)

    const appStateChangeHandler = mockAppAddListener.mock.calls[0][1]

    // 第一次抛错
    appStateChangeHandler({ isActive: false })
    appStateChangeHandler({ isActive: true })

    // 第二次仍能触发
    appStateChangeHandler({ isActive: false })
    appStateChangeHandler({ isActive: true })

    expect(callbacks.onForeground).toHaveBeenCalledTimes(2)
  })

  it('网络恢复时触发 onNetworkRecovery 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    // 模拟网络恢复
    const onlineHandler = addEventListenerSpy.mock.calls.find(
      (call) => call[0] === 'online',
    )?.[1] as EventListener

    onlineHandler?.(new Event('online'))

    expect(callbacks.onNetworkRecovery).toHaveBeenCalled()
  })

  it('原生网络恢复时通过 networkStatusChange 触发 onNetworkRecovery', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(mockNetworkAddListener).toHaveBeenCalledWith('networkStatusChange', expect.any(Function))
    const networkStatusChangeHandler = mockNetworkAddListener.mock.calls[0][1]

    networkStatusChangeHandler({ connected: false, connectionType: 'none' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })

    expect(callbacks.onNetworkRecovery).toHaveBeenCalledTimes(1)
  })

  it('原生网络监听注册成功后移除 online 兜底以避免重复恢复', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(removeEventListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
  })

  it('disposeAppLifecycle 清除所有监听器', async () => {
    const { initAppLifecycle, disposeAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)
    disposeAppLifecycle()

    expect(mockListenerHandle.remove).toHaveBeenCalled()
    expect(mockNetworkListenerHandle.remove).toHaveBeenCalled()
    expect(removeEventListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
  })
})

// ─── 纯 Web 环境测试 ──────────────────────────────────────────────────

describe('AppLifecycle — 纯 Web 环境', () => {
  let addEventListenerSpy: ReturnType<typeof vi.spyOn>
  let removeEventListenerSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    mockIsCapacitor.mockReturnValue(false)
    addEventListenerSpy = vi.spyOn(window, 'addEventListener')
    removeEventListenerSpy = vi.spyOn(window, 'removeEventListener')
    vi.resetModules()
  })

  afterEach(() => {
    addEventListenerSpy.mockRestore()
    removeEventListenerSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('注册 visibilitychange 事件监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(addEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })

  it('注册 online 事件监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(addEventListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
  })

  it('页面从隐藏变为可见时触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    // 模拟页面从隐藏变为可见
    const visibilitychangeHandler = addEventListenerSpy.mock.calls.find(
      (call) => call[0] === 'visibilitychange',
    )?.[1] as EventListener

    // 模拟 document.hidden 从 true 变为 false
    Object.defineProperty(document, 'hidden', { value: false, writable: true })
    visibilitychangeHandler?.(new Event('visibilitychange'))

    expect(callbacks.onForeground).toHaveBeenCalled()
  })

  it('网络恢复时触发 onNetworkRecovery 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    // 模拟网络恢复
    const onlineHandler = addEventListenerSpy.mock.calls.find(
      (call) => call[0] === 'online',
    )?.[1] as EventListener

    onlineHandler?.(new Event('online'))

    expect(callbacks.onNetworkRecovery).toHaveBeenCalled()
  })

  it('disposeAppLifecycle 清除所有事件监听器', async () => {
    const { initAppLifecycle, disposeAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)
    disposeAppLifecycle()

    expect(removeEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(removeEventListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
  })
})
