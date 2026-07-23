import { describe, expect, it, vi } from 'vitest'
import { CodexModelListCache, collectCodexModelNames } from '../../../src/runtime/codex/model-list'

describe('collectCodexModelNames', () => {
  it('loads every page, falls back to id, and de-duplicates names', async () => {
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ model: 'gpt-5.6-terra' }, { id: 'legacy-model' }],
        nextCursor: 'next-page',
      })
      .mockResolvedValueOnce({
        data: [{ model: 'gpt-5.6-terra' }, { model: 'gpt-5.6-sol' }],
        nextCursor: null,
      })

    await expect(collectCodexModelNames(listPage)).resolves.toEqual(
      new Set(['gpt-5.6-terra', 'legacy-model', 'gpt-5.6-sol']),
    )
    expect(listPage).toHaveBeenNthCalledWith(1, undefined)
    expect(listPage).toHaveBeenNthCalledWith(2, 'next-page')
  })
})

describe('CodexModelListCache', () => {
  it('caches a successful discovery for 24 hours', async () => {
    let now = 1_000
    const loadModels = vi.fn().mockResolvedValue(new Set(['gpt-5.6-terra']))
    const cache = new CodexModelListCache(loadModels, { now: () => now })

    await expect(cache.has('gpt-5.6-terra')).resolves.toBe(true)
    now += 24 * 60 * 60 * 1000 - 1
    await expect(cache.has('gpt-5.6-terra')).resolves.toBe(true)
    expect(loadModels).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent cache misses into one discovery', async () => {
    let resolve: ((models: Set<string>) => void) | undefined
    const loadModels = vi.fn(
      () =>
        new Promise<Set<string>>((complete) => {
          resolve = complete
        }),
    )
    const cache = new CodexModelListCache(loadModels)

    const first = cache.has('gpt-5.6-terra')
    const second = cache.has('gpt-5.6-sol')
    expect(loadModels).toHaveBeenCalledTimes(1)

    resolve?.(new Set(['gpt-5.6-terra', 'gpt-5.6-sol']))
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
  })

  it('refreshes after the TTL expires', async () => {
    let now = 1_000
    const loadModels = vi
      .fn()
      .mockResolvedValueOnce(new Set(['gpt-5.6-terra']))
      .mockResolvedValueOnce(new Set(['gpt-5.6-sol']))
    const cache = new CodexModelListCache(loadModels, { now: () => now })

    await expect(cache.has('gpt-5.6-terra')).resolves.toBe(true)
    now += 24 * 60 * 60 * 1000
    await expect(cache.has('gpt-5.6-sol')).resolves.toBe(true)
    expect(loadModels).toHaveBeenCalledTimes(2)
  })

  it('does not cache a failed discovery attempt', async () => {
    const loadModels = vi
      .fn()
      .mockRejectedValueOnce(new Error('model/list unavailable'))
      .mockResolvedValueOnce(new Set(['gpt-5.6-terra']))
    const cache = new CodexModelListCache(loadModels)

    await expect(cache.has('gpt-5.6-terra')).rejects.toThrow('model/list unavailable')
    await expect(cache.has('gpt-5.6-terra')).resolves.toBe(true)
    expect(loadModels).toHaveBeenCalledTimes(2)
  })
})
