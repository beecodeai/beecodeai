/**
 * Google Antigravity 模型目录缓存：30 分钟内避免每次打开模型选择器都等 ACP 目录探针。
 * 只缓存结构正常的成功结果（包括 options 为空的成功目录）；失败/结构异常不缓存。
 */
import type { BuiltinModels } from '../../schemas/wire-outbound/runtime'

export const ANTIGRAVITY_MODEL_CACHE_TTL_MS = 30 * 60_000

interface AntigravityModelCacheEntry {
  expiresAt: number
  builtinModels: BuiltinModels
}

const cache = new Map<string, AntigravityModelCacheEntry>()

export function antigravityModelCacheKey(executable: string, accountName: string | null): string {
  return [executable, accountName ?? ''].join('\u0000')
}

export function readAntigravityModelCache(
  key: string,
  now = Date.now(),
): BuiltinModels | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    cache.delete(key)
    return undefined
  }
  return entry.builtinModels
}

export function writeAntigravityModelCache(
  key: string,
  builtinModels: BuiltinModels,
  now = Date.now(),
): void {
  cache.set(key, {
    expiresAt: now + ANTIGRAVITY_MODEL_CACHE_TTL_MS,
    builtinModels,
  })
}

/** 登录成功 / 退出 / 切换账号时清理，下一次打开模型选择器重新读取。 */
export function clearAntigravityModelCache(): void {
  cache.clear()
}
