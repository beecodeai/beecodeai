import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const CACHE_KEY = 'beecodeai.manifest.v1.prod'

function response(manifest: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ manifest }),
  } as Response
}

async function loadService() {
  vi.resetModules()
  return await import('@/services/cloud-config')
}

describe('cloud manifest state', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it('manifest:null -> ready + manifest null + cache cleared', async () => {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ announcement: { id: 'old' } }))
    const service = await loadService()
    const { result } = renderHook(() => service.useCloudConfig())
    expect(result.current.status).toBe('loading')
    expect(result.current.manifest).toEqual({ announcement: { id: 'old' } })

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(null)))
    await act(async () => {
      await service.refreshCloudConfig()
    })

    expect(result.current.status).toBe('ready')
    expect(result.current.manifest).toBeNull()
    expect(window.localStorage.getItem(CACHE_KEY)).toBeNull()
  })

  it('request failure -> failed + cached manifest kept', async () => {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ announcement: { id: 'old' } }))
    const service = await loadService()
    const { result } = renderHook(() => service.useCloudConfig())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await act(async () => {
      await service.refreshCloudConfig()
    })

    expect(result.current.status).toBe('failed')
    expect(result.current.manifest).toEqual({ announcement: { id: 'old' } })
    expect(window.localStorage.getItem(CACHE_KEY)).not.toBeNull()
    expect(warn).toHaveBeenCalledWith('[cloud] manifest request failed', expect.any(Error))
  })

  it('success -> ready + fresh manifest + cache replaced', async () => {
    const service = await loadService()
    const { result } = renderHook(() => service.useCloudConfig())

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ contact: { imageUrl: 'a' } })))
    await act(async () => {
      await service.refreshCloudConfig()
    })

    expect(result.current.status).toBe('ready')
    expect(result.current.manifest).toEqual({ contact: { imageUrl: 'a' } })
    expect(JSON.parse(window.localStorage.getItem(CACHE_KEY) ?? 'null')).toEqual({
      contact: { imageUrl: 'a' },
    })
  })
})
