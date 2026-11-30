import type { BuiltinModels } from '../../schemas/wire-outbound/runtime'

/**
 * The CodeBuddy catalog changes at CodeBuddy release / plan / site level, not
 * minute level; the CLI's own product-config cache can be days old. This daemon
 * cache only avoids re-waiting for a catalog sync on every model-selector open.
 * 30 minutes: at most one sync wait per half hour, while still picking up a new
 * release/plan within a normal configuration session.
 */
export const CODEBUDDY_MODEL_CACHE_TTL_MS = 30 * 60_000

interface CodeBuddyModelCacheEntry {
  expiresAt: number
  builtinModels: BuiltinModels
}

const cache = new Map<string, CodeBuddyModelCacheEntry>()

export interface CodeBuddyModelCacheKeyInput {
  executable: string
  configDir: string
  accountName: string | null
  productEnvironment: string
}

export function codeBuddyModelCacheKey(input: CodeBuddyModelCacheKeyInput): string {
  return [
    input.executable,
    input.configDir,
    input.accountName ?? '',
    input.productEnvironment,
  ].join('\u0000')
}

export function readCodeBuddyModelCache(key: string, now = Date.now()): BuiltinModels | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    cache.delete(key)
    return undefined
  }
  return entry.builtinModels
}

export function writeCodeBuddyModelCache(
  key: string,
  builtinModels: BuiltinModels,
  now = Date.now(),
): void {
  cache.set(key, {
    expiresAt: now + CODEBUDDY_MODEL_CACHE_TTL_MS,
    builtinModels,
  })
}

/** Login success / logout invalidate the catalog for every account/site. */
export function clearCodeBuddyModelCache(): void {
  cache.clear()
}
