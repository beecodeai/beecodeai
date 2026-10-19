import { afterEach, describe, expect, it, vi } from 'vitest'
import { isCapacitor, isTauri } from '@/utils/platform'

afterEach(() => {
  delete (window as { Capacitor?: unknown }).Capacitor
  delete (globalThis as { isTauri?: unknown }).isTauri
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
