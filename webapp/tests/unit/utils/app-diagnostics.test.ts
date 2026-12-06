/**
 * app-diagnostics.test.ts — 全局诊断系统单元测试
 *
 * 测试意图：验证 reportError / installAppDiagnostics / 错误缓冲 / FIFO 淘汰
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { buildClientSegment } from '@/services/diagnostic-log'
import {
  installAppDiagnostics,
  registerEventLogProvider,
  reportError,
} from '@/utils/app-diagnostics'

// 清理诊断缓冲和 window 全局变量，避免跨测试污染
beforeEach(() => {
  // 先清空内部缓冲（模块级 errors 数组），再卸载 window 全局
  window.__APP_DIAGNOSTICS__?.clear()
  delete (window as any).__APP_DIAGNOSTICS__
})

describe('reportError', () => {
  it('追加 ErrorReport 到缓冲区', () => {
    installAppDiagnostics()
    reportError('uncaught', new Error('test error'))
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors).toHaveLength(1)
    expect(errors[0].message).toBe('test error')
    expect(errors[0].type).toBe('uncaught')
    expect(errors[0].timestamp).toBeGreaterThan(0)
  })

  it('包含 stack trace', () => {
    installAppDiagnostics()
    const error = new Error('with stack')
    reportError('caught', error)
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors[0].stack).toContain('with stack')
  })

  it('包含 componentStack', () => {
    installAppDiagnostics()
    reportError('error-boundary', new Error('render fail'), '\n  in App\n  in Layout')
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors[0].componentStack).toContain('App')
  })

  it('非 Error 对象转为 Error', () => {
    installAppDiagnostics()
    reportError('uncaught', 'string error')
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors[0].message).toBe('string error')
  })

  it('多种 type 都正确记录', () => {
    installAppDiagnostics()
    reportError('caught', new Error('a'))
    reportError('uncaught', new Error('b'))
    reportError('recovery', new Error('c'))
    reportError('error-boundary', new Error('d'))
    reportError('console.error', new Error('e'))
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors.map((e) => e.type)).toEqual([
      'caught',
      'uncaught',
      'recovery',
      'error-boundary',
      'console.error',
    ])
  })
})

describe('FIFO 缓冲淘汰', () => {
  it('超过 1000 条时淘汰最早的', () => {
    installAppDiagnostics()
    // 填满 1000 条
    for (let i = 0; i < 1000; i++) {
      reportError('uncaught', new Error(`err-${i}`))
    }
    expect(window.__APP_DIAGNOSTICS__!.errors).toHaveLength(1000)
    expect(window.__APP_DIAGNOSTICS__!.errors[0].message).toBe('err-0')

    // 再加 1 条，应该淘汰 err-0
    reportError('uncaught', new Error('err-1000'))
    const errors = window.__APP_DIAGNOSTICS__!.errors
    expect(errors).toHaveLength(1000)
    expect(errors[0].message).toBe('err-1')
    expect(errors[errors.length - 1].message).toBe('err-1000')
  })
})

describe('clear', () => {
  it('清空错误缓冲', () => {
    installAppDiagnostics()
    reportError('uncaught', new Error('a'))
    reportError('uncaught', new Error('b'))
    expect(window.__APP_DIAGNOSTICS__!.errors).toHaveLength(2)

    window.__APP_DIAGNOSTICS__!.clear()
    expect(window.__APP_DIAGNOSTICS__!.errors).toHaveLength(0)
    expect(window.__APP_DIAGNOSTICS__!.getErrors()).toHaveLength(0)
  })
})

describe('installAppDiagnostics', () => {
  it('幂等 — 重复调用不会覆盖', () => {
    installAppDiagnostics()
    reportError('uncaught', new Error('first'))
    const firstDiagnostics = window.__APP_DIAGNOSTICS__

    installAppDiagnostics() // 第二次调用
    expect(window.__APP_DIAGNOSTICS__).toBe(firstDiagnostics)
    expect(window.__APP_DIAGNOSTICS__!.errors).toHaveLength(1)
  })

  it('暴露 window.__APP_DIAGNOSTICS__', () => {
    expect(window.__APP_DIAGNOSTICS__).toBeUndefined()
    installAppDiagnostics()
    expect(window.__APP_DIAGNOSTICS__).toBeDefined()
    expect(typeof window.__APP_DIAGNOSTICS__!.getErrors).toBe('function')
    expect(typeof window.__APP_DIAGNOSTICS__!.getEventLog).toBe('function')
    expect(typeof window.__APP_DIAGNOSTICS__!.clear).toBe('function')
  })
})

describe('getEventLog', () => {
  it('未注册 provider 时返回空数组', () => {
    installAppDiagnostics()
    expect(window.__APP_DIAGNOSTICS__!.getEventLog()).toEqual([])
  })

  it('注册 provider 后返回数据', () => {
    installAppDiagnostics()
    const mockLog = [{ type: 'system' as const, subtype: 'init' as const }] as any[]
    registerEventLogProvider(() => mockLog)
    expect(window.__APP_DIAGNOSTICS__!.getEventLog()).toBe(mockLog)
  })
})

describe('console.error 拦截', () => {
  it('console.error 调用被追加到诊断缓冲', () => {
    installAppDiagnostics()
    console.error('[Test] simulated error')
    // console.error 拦截器会将消息追加到 errors
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors.length).toBeGreaterThanOrEqual(1)
    const found = errors.find((e) => e.message.includes('simulated error'))
    expect(found).toBeDefined()
    expect(found!.type).toBe('console.error')
  })

  it('reportError 内部的 console.error 不触发无限递归', () => {
    installAppDiagnostics()
    // reportError 本身不调用 console.error，但拦截器调用 reportError
    // 连续调用多次不应栈溢出
    for (let i = 0; i < 100; i++) {
      console.error(`[Stress] error-${i}`)
    }
    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors.length).toBeGreaterThanOrEqual(100)
  })
})

describe('console hook → 诊断日志 sink', () => {
  it('SDK 行原样透传', async () => {
    installAppDiagnostics()
    const sdkLine = `[${new Date().toISOString()}] [sdk:warn] WS attempt timed out {"requestId":"app-1"}`
    console.warn(sdkLine)
    const text = (await buildClientSegment()).text
    expect(text).toContain(sdkLine)
  })

  it('非 SDK 调用包成 [app:<level>]', async () => {
    installAppDiagnostics()
    console.info('[connection]', 'connected')
    const text = (await buildClientSegment()).text
    expect(text).toContain('[app:info] [connection] connected')
  })

  it('换行转义为字面 \\n', async () => {
    installAppDiagnostics()
    console.warn('line1\nline2')
    const text = (await buildClientSegment()).text
    expect(text).toContain('line1\\nline2')
  })

  it('console.debug 默认不落盘', async () => {
    installAppDiagnostics()
    const marker = 'debug-marker-should-not-land'
    console.debug(marker)
    const text = (await buildClientSegment()).text
    expect(text).not.toContain(marker)
  })

  it('reportError 也会写一行（非 console 来源）', async () => {
    installAppDiagnostics()
    reportError('uncaught', new Error('line-from-reportError'))
    const text = (await buildClientSegment()).text
    expect(text).toContain('uncaught line-from-reportError')
  })
})

describe('浏览器良性告警过滤与监听器守卫', () => {
  function dispatchError(message: string): void {
    window.dispatchEvent(new ErrorEvent('error', { message, error: new Error(message) }))
  }

  it('ResizeObserver 良性告警不进 errors、不落日志', async () => {
    installAppDiagnostics()
    dispatchError('ResizeObserver loop completed with undelivered notifications.')

    const errors = window.__APP_DIAGNOSTICS__!.getErrors()
    expect(errors.some((e) => e.message.includes('ResizeObserver loop'))).toBe(false)
    const text = (await buildClientSegment()).text
    expect(text).not.toContain('ResizeObserver loop')
  })

  it('ResizeObserver limit exceeded 同样忽略', () => {
    installAppDiagnostics()
    dispatchError('ResizeObserver loop limit exceeded')

    expect(
      window
        .__APP_DIAGNOSTICS__!.getErrors()
        .some((e) => e.message.includes('ResizeObserver loop')),
    ).toBe(false)
  })

  it('普通未捕获错误仍上报并落日志', async () => {
    installAppDiagnostics()
    dispatchError('real-boom-marker')

    expect(
      window.__APP_DIAGNOSTICS__!.getErrors().some((e) => e.message === 'real-boom-marker'),
    ).toBe(true)
    const text = (await buildClientSegment()).text
    expect(text).toContain('real-boom-marker')
  })

  it('重复 install 不重复挂 window 监听（同一事件只上报一次）', () => {
    installAppDiagnostics()
    // 模拟 HMR / 测试里全局被清掉后再次 install
    delete (window as { __APP_DIAGNOSTICS__?: unknown }).__APP_DIAGNOSTICS__
    installAppDiagnostics()

    dispatchError('once-marker')

    const count = window
      .__APP_DIAGNOSTICS__!.getErrors()
      .filter((e) => e.message === 'once-marker').length
    expect(count).toBe(1)
  })
})
