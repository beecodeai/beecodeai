import { beforeEach, describe, expect, it } from 'vitest'
import {
  CODEBUDDY_MODEL_CACHE_TTL_MS,
  clearCodeBuddyModelCache,
  codeBuddyModelCacheKey,
  readCodeBuddyModelCache,
  writeCodeBuddyModelCache,
} from '../../../src/runtime/codebuddy/model-cache'
import type { BuiltinModels } from '../../../src/schemas/wire-outbound/runtime'

const models: BuiltinModels = {
  supported: true,
  loggedIn: true,
  status: 'ok',
  account: null,
  items: [{ value: '', displayName: '默认模型', description: '' }],
  emptyMessage: '',
}

const key = codeBuddyModelCacheKey({
  executable: '/bin/codebuddy',
  configDir: '/home/user/.codebuddy',
  accountName: 'account',
  productEnvironment: 'internal',
})

beforeEach(() => {
  clearCodeBuddyModelCache()
})

describe('codeBuddyModelCache', () => {
  it('uses a 30 minute TTL', () => {
    expect(CODEBUDDY_MODEL_CACHE_TTL_MS).toBe(30 * 60_000)
  })

  it('returns a cached list until it expires', () => {
    const now = 1_000
    writeCodeBuddyModelCache(key, models, now)
    expect(readCodeBuddyModelCache(key, now + CODEBUDDY_MODEL_CACHE_TTL_MS - 1)).toBe(models)
    expect(readCodeBuddyModelCache(key, now + CODEBUDDY_MODEL_CACHE_TTL_MS)).toBeUndefined()
  })

  it('keeps different account/site/executable keys apart', () => {
    writeCodeBuddyModelCache(key, models, 1_000)
    expect(
      readCodeBuddyModelCache(
        codeBuddyModelCacheKey({
          executable: '/bin/codebuddy',
          configDir: '/home/user/.codebuddy',
          accountName: 'other',
          productEnvironment: 'internal',
        }),
        1_000,
      ),
    ).toBeUndefined()
    expect(
      readCodeBuddyModelCache(
        codeBuddyModelCacheKey({
          executable: '/bin/codebuddy',
          configDir: '/home/user/.codebuddy',
          accountName: 'account',
          productEnvironment: 'external',
        }),
        1_000,
      ),
    ).toBeUndefined()
  })

  it('clears on login/logout', () => {
    writeCodeBuddyModelCache(key, models, 1_000)
    clearCodeBuddyModelCache()
    expect(readCodeBuddyModelCache(key, 1_000)).toBeUndefined()
  })
})
