import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import {
  CodexBundledCatalogCache,
  getCodexBundledModel,
  loadCodexBundledCatalog,
  parseCodexBundledCatalog,
} from '../../../src/runtime/codex/model-catalog'

const terra = {
  slug: 'gpt-5.6-terra',
  context_window: 272000,
  max_context_window: 272000,
  effective_context_window_percent: 95,
  supported_reasoning_levels: [{ effort: 'medium' }],
  input_modalities: ['text', 'image'],
  nested: { preserved: true },
}

describe('parseCodexBundledCatalog', () => {
  it('preserves complete bundled entries', () => {
    expect(parseCodexBundledCatalog(JSON.stringify({ models: [terra] }))).toEqual({
      models: [terra],
    })
  })

  it('rejects duplicate model slugs', () => {
    expect(() => parseCodexBundledCatalog(JSON.stringify({ models: [terra, terra] }))).toThrow(
      'duplicate model slug: gpt-5.6-terra',
    )
  })

  it('rejects an empty models list', () => {
    expect(() => parseCodexBundledCatalog(JSON.stringify({ models: [] }))).toThrow(
      'models array must not be empty',
    )
  })
})

describe('CodexBundledCatalogCache', () => {
  it('shares concurrent loads and indexes entries by slug', async () => {
    let resolve: ((catalog: { models: (typeof terra)[] }) => void) | undefined
    const loadCatalog = vi.fn(
      () =>
        new Promise<{ models: (typeof terra)[] }>((complete) => {
          resolve = complete
        }),
    )
    const cache = new CodexBundledCatalogCache(loadCatalog)

    const first = cache.find('gpt-5.6-terra')
    const second = cache.find('unknown')
    expect(loadCatalog).toHaveBeenCalledTimes(1)

    resolve?.({ models: [terra] })
    await expect(Promise.all([first, second])).resolves.toEqual([terra, undefined])
  })

  it('refreshes an expired catalog cache entry', async () => {
    let now = 1_000
    const loadCatalog = vi
      .fn()
      .mockResolvedValueOnce({ models: [terra] })
      .mockResolvedValueOnce({ models: [{ ...terra, slug: 'gpt-5.6-sol' }] })
    const cache = new CodexBundledCatalogCache(loadCatalog, { now: () => now, ttlMs: 10 })

    await expect(cache.find('gpt-5.6-terra')).resolves.toEqual(terra)
    now += 10
    await expect(cache.find('gpt-5.6-sol')).resolves.toMatchObject({ slug: 'gpt-5.6-sol' })
    expect(loadCatalog).toHaveBeenCalledTimes(2)
  })
})

describe('loadCodexBundledCatalog', () => {
  it('reports a real spawn system error as an error code rather than an exit code', async () => {
    const execute = promisify(execFile)

    await expect(
      loadCodexBundledCatalog(async () => await execute('codex-does-not-exist', [])),
    ).rejects.toThrow('error code ENOENT')
  })

  it('reports real execFile timeout facts and the configured command timeout', async () => {
    const execute = promisify(execFile)

    await expect(
      loadCodexBundledCatalog(
        async () =>
          await execute(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { timeout: 10 }),
      ),
    ).rejects.toThrow('signal SIGTERM, killed, configured timeout 15000ms')
  })
})

describe('getCodexBundledModel', () => {
  it('includes command-prefix arguments when loading a catalog', async () => {
    const executable = process.execPath
    const script = 'process.stdout.write(JSON.stringify({models:[{slug:"prefixed"}]}))'

    await expect(
      getCodexBundledModel('prefixed', executable, ['-e', script]),
    ).resolves.toMatchObject({ slug: 'prefixed' })
  })
})
