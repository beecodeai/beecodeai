import { afterEach, describe, expect, it, vi } from 'vitest'
import { isCapacitor } from '@/utils/platform'

afterEach(() => {
  delete (window as { Capacitor?: unknown }).Capacitor
})

describe('isCapacitor', () => {
  it('网页端存在 Capacitor Web runtime 时返回 false', () => {
    ;(window as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
      isNativePlatform: vi.fn(() => false),
    }

    expect(isCapacitor()).toBe(false)
  })
})
