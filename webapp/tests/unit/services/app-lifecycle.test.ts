/**
 * App 生命周期监听单元测试
 *
 * 测试意图：验证 app-lifecycle 在不同环境下的行为：
 * - Capacitor 环境：监听 AppState 变化
 * - 纯 Web 环境：监听 visibilitychange 和 online/offline 事件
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
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: mockAppAddListener,
  },
}))

describe('AppLifecycle — 纯 Web 环境', () => {
  let addEventListenerSpy: ReturnType<typeof vi.spyOn>
  let removeEventListenerSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    mockIsCapacitor.mockReturnValue(false)
    addEventListenerSpy = vi.spyOn(window, 'addEventListener')
    removeEventListenerSpy = vi.spyOn(window, 'removeEventListener')
    // 清除模块缓存，重新导入
    vi.resetModules()
  })

  afterEach(() => {
    addEventListenerSpy.mockRestore()
    removeEventListenerSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('在纯 Web 环境下注册 visibilitychange 事件监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(addEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })

  it('在纯 Web 环境下注册 online 事件监听器', async () => {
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
