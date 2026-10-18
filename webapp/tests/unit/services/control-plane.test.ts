import { afterEach, describe, expect, it } from 'vitest'
import { controlPlane } from '@/services/control-plane'

afterEach(() => {
  delete (globalThis as { isTauri?: unknown }).isTauri
})

describe('control-plane guard', () => {
  it('非桌面调用被守卫拒绝，不加载 @tauri-apps/api', async () => {
    await expect(controlPlane.status()).rejects.toThrow('该能力仅在桌面端可用')
  })
})
