/**
 * App 生命周期监听单元测试
 *
 * 测试意图：验证 app-lifecycle 在不同环境下的行为：
 * - Capacitor 环境：监听 Activity resume + online 事件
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

  it('注册 resume 监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(mockAppAddListener).toHaveBeenCalledWith('resume', expect.any(Function))
  })

  it('Activity 仅经历 pause/resume 时也触发 onForeground', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(mockAppAddListener).toHaveBeenCalledWith('resume', expect.any(Function))
    const resumeHandler = mockAppAddListener.mock.calls.find((call) => call[0] === 'resume')?.[1]

    resumeHandler?.()

    expect(callbacks.onForeground).toHaveBeenCalledTimes(1)
  })

  it('resume 注册同步失败后下一次初始化会重试', async () => {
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

  it('注册可见性打点并在事件触发时记录时序（Capacitor 也注册）', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(addEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(addEventListenerSpy).toHaveBeenCalledWith('pagehide', expect.any(Function))
    expect(addEventListenerSpy).toHaveBeenCalledWith('pageshow', expect.any(Function))

    const handler = (type: string) =>
      addEventListenerSpy.mock.calls.find((call) => call[0] === type)?.[1] as EventListener
    Object.defineProperty(document, 'hidden', { value: true, writable: true, configurable: true })
    handler('visibilitychange')(new Event('visibilitychange'))
    handler('pagehide')(new Event('pagehide'))
    handler('pageshow')(new Event('pageshow'))

    expect(info).toHaveBeenCalledWith('[lifecycle] visibilitychange hidden=true')
    expect(info).toHaveBeenCalledWith('[lifecycle] pagehide')
    expect(info).toHaveBeenCalledWith('[lifecycle] pageshow')
    // Capacitor 前台恢复仍走 resume，不由 visibilitychange 触发
    expect(callbacks.onForeground).not.toHaveBeenCalled()
    info.mockRestore()
  })

  it('resume 注册失败时摘掉已注册的可见性监听，重试后不重复挂载', async () => {
    mockAppAddListener
      .mockImplementationOnce(() => {
        throw new Error('plugin unavailable')
      })
      .mockResolvedValueOnce(mockListenerHandle)
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await expect(initAppLifecycle(callbacks)).rejects.toThrow('plugin unavailable')
    expect(removeEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(removeEventListenerSpy).toHaveBeenCalledWith('pagehide', expect.any(Function))
    expect(removeEventListenerSpy).toHaveBeenCalledWith('pageshow', expect.any(Function))

    addEventListenerSpy.mockClear()
    await initAppLifecycle(callbacks)
    expect(
      addEventListenerSpy.mock.calls.filter((call) => call[0] === 'visibilitychange'),
    ).toHaveLength(1)
  })

  it('注册 online 事件监听器（Capacitor 环境也注册）', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(addEventListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
  })

  it('resume 时触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const resumeHandler = mockAppAddListener.mock.calls[0][1]
    resumeHandler()

    expect(callbacks.onForeground).toHaveBeenCalled()
  })

  it('注册监听器本身不触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(callbacks.onForeground).not.toHaveBeenCalled()
  })

  it('不依赖 appStateChange 监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    expect(mockAppAddListener).not.toHaveBeenCalledWith('appStateChange', expect.any(Function))
  })

  it('多次 resume 正确触发回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const resumeHandler = mockAppAddListener.mock.calls[0][1]
    resumeHandler()
    expect(callbacks.onForeground).toHaveBeenCalledTimes(1)

    resumeHandler()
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

    const resumeHandler = mockAppAddListener.mock.calls[0][1]
    resumeHandler()
    resumeHandler()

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

  it('首个 networkStatusChange 只建立基线，不触发重连', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const networkStatusChangeHandler = mockNetworkAddListener.mock.calls[0][1]
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })

    expect(callbacks.onNetworkRecovery).not.toHaveBeenCalled()
  })

  it('同一连通状态的重复 networkStatusChange 被去重（onCapabilitiesChanged 噪声）', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const networkStatusChangeHandler = mockNetworkAddListener.mock.calls[0][1]
    networkStatusChangeHandler({ connected: false, connectionType: 'none' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })
    // Android 的 onCapabilitiesChanged 会对同一网络反复回调相同 payload
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })

    expect(callbacks.onNetworkRecovery).toHaveBeenCalledTimes(1)
  })

  it('onNetworkAvailable 覆盖每个 connected:true 事件（含被去重的重复事件）', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = {
      onForeground: vi.fn(),
      onNetworkAvailable: vi.fn(),
      onNetworkRecovery: vi.fn(),
    }

    await initAppLifecycle(callbacks)

    const handler = mockNetworkAddListener.mock.calls[0][1]
    handler({ connected: false, connectionType: 'none' })
    handler({ connected: true, connectionType: 'wifi' })
    handler({ connected: true, connectionType: 'wifi' })
    handler({ connected: true, connectionType: 'wifi' })

    expect(callbacks.onNetworkAvailable).toHaveBeenCalledTimes(3)
    expect(callbacks.onNetworkRecovery).toHaveBeenCalledTimes(1)
  })

  it('首个 networkStatusChange 也上报 onNetworkAvailable（供未连接时取消退避）', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = {
      onForeground: vi.fn(),
      onNetworkAvailable: vi.fn(),
      onNetworkRecovery: vi.fn(),
    }

    await initAppLifecycle(callbacks)

    const handler = mockNetworkAddListener.mock.calls[0][1]
    handler({ connected: true, connectionType: 'wifi' })

    expect(callbacks.onNetworkAvailable).toHaveBeenCalledTimes(1)
    expect(callbacks.onNetworkRecovery).not.toHaveBeenCalled()
  })

  it('连接类型从 wifi 变为 cellular 时视为网络恢复', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const networkStatusChangeHandler = mockNetworkAddListener.mock.calls[0][1]
    networkStatusChangeHandler({ connected: false, connectionType: 'none' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })
    networkStatusChangeHandler({ connected: true, connectionType: 'cellular' })

    expect(callbacks.onNetworkRecovery).toHaveBeenCalledTimes(2)
  })

  it('wifi↔unknown 抖动不触发网络恢复', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)

    const networkStatusChangeHandler = mockNetworkAddListener.mock.calls[0][1]
    networkStatusChangeHandler({ connected: false, connectionType: 'none' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })
    networkStatusChangeHandler({ connected: true, connectionType: 'unknown' })
    networkStatusChangeHandler({ connected: true, connectionType: 'wifi' })

    expect(callbacks.onNetworkRecovery).toHaveBeenCalledTimes(1)
  })

  it('disposeAppLifecycle 重置网络基线', async () => {
    const { initAppLifecycle, disposeAppLifecycle } = await import('@/services/app-lifecycle.js')
    const callbacks = { onForeground: vi.fn(), onNetworkRecovery: vi.fn() }

    await initAppLifecycle(callbacks)
    const firstHandler = mockNetworkAddListener.mock.calls[0][1]
    firstHandler({ connected: false, connectionType: 'none' })
    firstHandler({ connected: true, connectionType: 'wifi' })
    expect(callbacks.onNetworkRecovery).toHaveBeenCalledTimes(1)

    disposeAppLifecycle()
    await initAppLifecycle(callbacks)
    const secondHandler = mockNetworkAddListener.mock.calls[1][1]
    // 基线已重置：首个事件只建立基线，不触发重连
    secondHandler({ connected: true, connectionType: 'wifi' })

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

// ─── 前台订阅（页面回到前台读状态） ────────────────────────────────────

describe('AppLifecycle — 前台订阅', () => {
  let addEventListenerSpy: ReturnType<typeof vi.spyOn>
  let removeEventListenerSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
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

  it('页面先订阅、initAppLifecycle 后初始化时也能收到原生 resume', async () => {
    mockIsCapacitor.mockReturnValue(true)
    const { onForeground } = await import('@/services/app-lifecycle.js')
    const listener = vi.fn()

    onForeground(listener)

    await vi.waitFor(() => {
      expect(mockAppAddListener).toHaveBeenCalledWith('resume', expect.any(Function))
    })
    const resumeHandler = mockAppAddListener.mock.calls[0][1] as () => void
    resumeHandler()

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('同一事件只派发一次：页面订阅和 initAppLifecycle 回调各收到一次，原生 resume 只注册一个', async () => {
    mockIsCapacitor.mockReturnValue(true)
    const { initAppLifecycle, onForeground } = await import('@/services/app-lifecycle.js')
    const pageListener = vi.fn()
    const initListener = vi.fn()

    onForeground(pageListener)
    await initAppLifecycle({ onForeground: initListener })

    const resumeHandler = mockAppAddListener.mock.calls[0][1] as () => void
    resumeHandler()

    expect(pageListener).toHaveBeenCalledTimes(1)
    expect(initListener).toHaveBeenCalledTimes(1)
    expect(mockAppAddListener).toHaveBeenCalledTimes(1)
  })

  it('退订后不再收到前台信号', async () => {
    mockIsCapacitor.mockReturnValue(true)
    const { onForeground } = await import('@/services/app-lifecycle.js')
    const listener = vi.fn()

    const off = onForeground(listener)
    await vi.waitFor(() => {
      expect(mockAppAddListener).toHaveBeenCalled()
    })
    off()

    const resumeHandler = mockAppAddListener.mock.calls[0][1] as () => void
    resumeHandler()

    expect(listener).not.toHaveBeenCalled()
  })

  it('一个订阅者抛错不影响其它订阅者', async () => {
    mockIsCapacitor.mockReturnValue(true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { onForeground } = await import('@/services/app-lifecycle.js')
    const broken = vi.fn(() => {
      throw new Error('read failed')
    })
    const healthy = vi.fn()

    onForeground(broken)
    onForeground(healthy)
    await vi.waitFor(() => {
      expect(mockAppAddListener).toHaveBeenCalled()
    })

    const resumeHandler = mockAppAddListener.mock.calls[0][1] as () => void
    resumeHandler()

    expect(healthy).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('纯 Web 环境：visibilitychange 变为可见时派发给订阅者', async () => {
    mockIsCapacitor.mockReturnValue(false)
    const { onForeground } = await import('@/services/app-lifecycle.js')
    const listener = vi.fn()

    onForeground(listener)
    await vi.waitFor(() => {
      expect(addEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    })
    const handler = addEventListenerSpy.mock.calls.find(
      (call) => call[0] === 'visibilitychange',
    )?.[1] as EventListener

    Object.defineProperty(document, 'hidden', { value: false, writable: true, configurable: true })
    handler(new Event('visibilitychange'))

    expect(listener).toHaveBeenCalledTimes(1)
  })
})
