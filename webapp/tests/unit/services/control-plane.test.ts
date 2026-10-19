import { afterEach, describe, expect, it } from 'vitest'
import { controlPlane } from '@/services/control-plane'

afterEach(() => {
  delete (globalThis as { isTauri?: unknown }).isTauri
})

describe('control-plane guard', () => {
  it('非桌面调用被守卫拒绝，不加载 @tauri-apps/api', async () => {
    await expect(controlPlane.status()).rejects.toThrow('该能力仅在桌面端可用')
  })

  it('更新命令同样受桌面守卫', async () => {
    await expect(controlPlane.updateStatus()).rejects.toThrow('该能力仅在桌面端可用')
    await expect(controlPlane.checkUpdate()).rejects.toThrow('该能力仅在桌面端可用')
    await expect(controlPlane.downloadUpdate()).rejects.toThrow('该能力仅在桌面端可用')
    await expect(controlPlane.applyUpdate()).rejects.toThrow('该能力仅在桌面端可用')
  })
})
