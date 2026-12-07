import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerHealth } from '@/lib/sdk/modules/server'
import {
  applyServerHealth,
  refreshServerFeatures,
  useServerFeaturesStore,
} from '@/services/server-features-store'

beforeEach(() => {
  useServerFeaturesStore.setState({ giteaEnabled: false })
})

describe('server features store', () => {
  it('applies giteaEnabled from Server health', () => {
    applyServerHealth({ giteaEnabled: false })
    expect(useServerFeaturesStore.getState().giteaEnabled).toBe(false)

    applyServerHealth({ giteaEnabled: true })
    expect(useServerFeaturesStore.getState().giteaEnabled).toBe(true)
  })

  it('keeps the previous value when the field is missing', () => {
    // 字段缺失 = 这次没读到（数据库不可用 / 查询超时），不是「已关闭」，更不是「已启用」。
    applyServerHealth({ giteaEnabled: true })
    applyServerHealth({})
    expect(useServerFeaturesStore.getState().giteaEnabled).toBe(true)
    applyServerHealth({ giteaEnabled: false })
    applyServerHealth({})
    expect(useServerFeaturesStore.getState().giteaEnabled).toBe(false)
  })

  it('refreshes the flag through the health RPC', async () => {
    const health = vi.fn().mockResolvedValue({ giteaEnabled: false } as ServerHealth)
    await refreshServerFeatures({ server: { health } })

    expect(health).toHaveBeenCalledOnce()
    expect(useServerFeaturesStore.getState().giteaEnabled).toBe(false)
  })
})
