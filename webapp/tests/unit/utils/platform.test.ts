import { afterEach, describe, expect, it, vi } from 'vitest'
import { isCapacitor, isMacos, isTauri, isTouchPrimary } from '@/utils/platform'

afterEach(() => {
  delete (window as { Capacitor?: unknown }).Capacitor
  delete (globalThis as { isTauri?: unknown }).isTauri
  vi.unstubAllGlobals()
})

describe('isCapacitor', () => {
  it('网页端存在 Capacitor Web runtime 时返回 false', () => {
    ;(window as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
      isNativePlatform: vi.fn(() => false),
    }

    expect(isCapacitor()).toBe(false)
  })
})

describe('isTauri', () => {
  it('官方语义 globalThis.isTauri === true', () => {
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    expect(isTauri()).toBe(true)
  })

  it('非桌面或 isTauri=false 时返回 false', () => {
    expect(isTauri()).toBe(false)
    ;(globalThis as { isTauri?: boolean }).isTauri = false
    expect(isTauri()).toBe(false)
  })
})

describe('isMacos', () => {
  it('macOS 浏览器 / WKWebView 的 platform 是 MacIntel', () => {
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    })
    expect(isMacos()).toBe(true)
  })

  it('platform 被改写时用 UA 兜底', () => {
    vi.stubGlobal('navigator', {
      platform: '',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    })
    expect(isMacos()).toBe(true)
  })

  it('Windows / Linux 返回 false', () => {
    vi.stubGlobal('navigator', {
      platform: 'Win32',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    })
    expect(isMacos()).toBe(false)
    vi.stubGlobal('navigator', {
      platform: 'Linux x86_64',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    })
    expect(isMacos()).toBe(false)
  })
})

describe('isTouchPrimary', () => {
  it('触摸设备（pointer: coarse）返回 true', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
    expect(isTouchPrimary()).toBe(true)
  })

  it('鼠标 / 触控板（pointer: fine）返回 false', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(isTouchPrimary()).toBe(false)
  })

  it('环境不支持 matchMedia 时按桌面处理', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(isTouchPrimary()).toBe(false)
  })
})
