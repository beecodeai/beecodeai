import { beforeEach, describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_MODEL_CACHE_TTL_MS,
  antigravityModelCacheKey,
  clearAntigravityModelCache,
  readAntigravityModelCache,
  writeAntigravityModelCache,
} from '../../../src/runtime/antigravity/model-cache'
import type { BuiltinModels } from '../../../src/schemas/wire-outbound/runtime'

const models: BuiltinModels = {
  supported: true,
  loggedIn: true,
  status: 'ok',
  account: null,
  items: [{ value: '', displayName: '默认模型', description: '' }],
  emptyMessage: '',
}

beforeEach(() => {
  clearAntigravityModelCache()
})

describe('antigravityModelCache', () => {
  it('uses a 30 minute TTL and expires entries', () => {
    expect(ANTIGRAVITY_MODEL_CACHE_TTL_MS).toBe(30 * 60_000)
    const key = antigravityModelCacheKey('/bin/agy', 'a@b.c')
    writeAntigravityModelCache(key, models, 1_000)
    expect(readAntigravityModelCache(key, 1_000 + ANTIGRAVITY_MODEL_CACHE_TTL_MS - 1)).toBe(models)
    expect(readAntigravityModelCache(key, 1_000 + ANTIGRAVITY_MODEL_CACHE_TTL_MS)).toBeUndefined()
  })

  it('keys by executable and account name', () => {
    writeAntigravityModelCache(antigravityModelCacheKey('/bin/agy', 'a@b.c'), models, 1_000)
    expect(
      readAntigravityModelCache(antigravityModelCacheKey('/bin/agy', 'other@b.c'), 1_000),
    ).toBeUndefined()
    expect(
      readAntigravityModelCache(antigravityModelCacheKey('/other/agy', 'a@b.c'), 1_000),
    ).toBeUndefined()
  })

  it('clears all entries on login/logout', () => {
    const key = antigravityModelCacheKey('/bin/agy', 'a@b.c')
    writeAntigravityModelCache(key, models, 1_000)
    clearAntigravityModelCache()
    expect(readAntigravityModelCache(key, 1_000)).toBeUndefined()
  })
})
