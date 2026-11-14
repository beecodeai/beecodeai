import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readCachedManifest, refreshCloudConfig } from '@/services/cloud-config'

const CACHE_KEY = 'beecodeai.manifest.v1'

function response(manifest: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ manifest }),
  } as Response
}

describe('cloud manifest cache', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  it('成功且非 null 时整体替换缓存', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ contact: { imageUrl: 'a' } })))
    await refreshCloudConfig()
    expect(readCachedManifest()).toEqual({ contact: { imageUrl: 'a' } })
  })

  it('请求失败时保留旧缓存', async () => {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ announcement: { id: 'old' } }))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await refreshCloudConfig()
    expect(readCachedManifest()).toEqual({ announcement: { id: 'old' } })
  })

  it('manifest:null 视为没有新数据，保留旧缓存', async () => {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ announcement: { id: 'old' } }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(null)))
    await refreshCloudConfig()
    expect(readCachedManifest()).toEqual({ announcement: { id: 'old' } })
  })

  it('解析失败视为没有新数据，保留旧缓存', async () => {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ announcement: { id: 'old' } }))
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('bad json')
        },
      } as Response),
    )
    await refreshCloudConfig()
    expect(readCachedManifest()).toEqual({ announcement: { id: 'old' } })
  })
})
