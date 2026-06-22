/**
 * app-lifecycle 单元测试
 *
 * 验证 Capacitor AppState 监听、前台回调触发、幂等初始化、dispose 清理。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── Mock @capacitor/app ─────────────────────────────────────────────────

type AppStateChangeHandler = (state: { isActive: boolean }) => void
let capturedListener: AppStateChangeHandler | null = null

const mockRemove = vi.fn()
const mockAddListener = vi.fn((eventName: string, handler: AppStateChangeHandler) => {
  if (eventName === 'appStateChange') {
    capturedListener = handler
  }
  return Promise.resolve({ remove: mockRemove })
})

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: (...args: unknown[]) => mockAddListener(...args),
  },
}))

// ─── Mock @/utils/platform ──────────────────────────────────────────────

vi.mock('@/utils/platform', () => ({
  isCapacitor: () => true,
}))

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(async () => {
  capturedListener = null
  mockRemove.mockClear()
  mockAddListener.mockClear()
  // 每次测试前重置模块状态
  const { disposeAppLifecycle } = await import('@/services/app-lifecycle.js')
  disposeAppLifecycle()
})

describe('initAppLifecycle', () => {
  it('注册 appStateChange 监听器', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    await initAppLifecycle({})

    expect(mockAddListener).toHaveBeenCalledWith('appStateChange', expect.any(Function))
    expect(capturedListener).not.toBeNull()
  })

  it('从后台恢复时触发 onForeground 回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const onForeground = vi.fn()
    await initAppLifecycle({ onForeground })

    capturedListener!({ isActive: false })
    capturedListener!({ isActive: true })

    expect(onForeground).toHaveBeenCalledTimes(1)
  })

  it('前台 → 前台不触发回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const onForeground = vi.fn()
    await initAppLifecycle({ onForeground })

    // 初始状态是前台，再发 isActive: true 不应触发
    capturedListener!({ isActive: true })
    expect(onForeground).not.toHaveBeenCalled()
  })

  it('前台 → 后台不触发 onForeground', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const onForeground = vi.fn()
    await initAppLifecycle({ onForeground })

    capturedListener!({ isActive: false })
    expect(onForeground).not.toHaveBeenCalled()
  })

  it('重复调用 initAppLifecycle 不重复注册监听', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    await initAppLifecycle({})
    await initAppLifecycle({})
    await initAppLifecycle({})

    expect(mockAddListener).toHaveBeenCalledTimes(1)
  })

  it('多次前后台切换正确触发回调', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const onForeground = vi.fn()
    await initAppLifecycle({ onForeground })

    for (let i = 1; i <= 3; i++) {
      capturedListener!({ isActive: false })
      capturedListener!({ isActive: true })
      expect(onForeground).toHaveBeenCalledTimes(i)
    }
  })

  it('onForeground 回调抛错不影响监听器本身', async () => {
    const { initAppLifecycle } = await import('@/services/app-lifecycle.js')
    const onForeground = vi.fn(() => {
      throw new Error('boom')
    })
    await initAppLifecycle({ onForeground })

    // 回调抛错被源码 catch，不冒泡
    capturedListener!({ isActive: false })
    capturedListener!({ isActive: true })
    expect(onForeground).toHaveBeenCalledTimes(1)

    // 监听器仍在，后续触发正常
    capturedListener!({ isActive: false })
    capturedListener!({ isActive: true })
    expect(onForeground).toHaveBeenCalledTimes(2)
  })
})

describe('disposeAppLifecycle', () => {
  it('清除监听器并重置状态，之后可重新注册', async () => {
    const { initAppLifecycle, disposeAppLifecycle } = await import('@/services/app-lifecycle.js')
    await initAppLifecycle({})

    // 清除 beforeEach 和测试中 initAppLifecycle 累积的 mock 计数
    mockRemove.mockClear()

    disposeAppLifecycle()
    expect(mockRemove).toHaveBeenCalledTimes(1)

    // 可以重新注册
    const onForeground = vi.fn()
    await initAppLifecycle({ onForeground })

    // 新监听器正常工作
    const newListener = mockAddListener.mock.calls[
      mockAddListener.mock.calls.length - 1
    ][1] as AppStateChangeHandler
    newListener({ isActive: false })
    newListener({ isActive: true })
    expect(onForeground).toHaveBeenCalledTimes(1)
  })
})

describe('isLastActive', () => {
  it('初始值为 true', async () => {
    const { isLastActive } = await import('@/services/app-lifecycle.js')
    expect(isLastActive()).toBe(true)
  })

  it('跟随状态变化更新', async () => {
    const { initAppLifecycle, isLastActive } = await import('@/services/app-lifecycle.js')
    await initAppLifecycle({})

    expect(isLastActive()).toBe(true)
    capturedListener!({ isActive: false })
    expect(isLastActive()).toBe(false)
    capturedListener!({ isActive: true })
    expect(isLastActive()).toBe(true)
  })
})
