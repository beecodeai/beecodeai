import { isCanonicalBuildId } from '@/lib/schemas/build-id'

declare const __BEECODEAI_BUILD_ID__: string | undefined

export const buildId: string | undefined = __BEECODEAI_BUILD_ID__

export type BuildIdOrder = 'older' | 'same' | 'newer' | 'unknown'

/**
 * 比较两个 buildId 的新旧。
 *
 * buildId = 14 位时间戳 + '-' + sha；只按时间戳前缀比较：
 * 同一秒打出的两个不同 sha 不判谁更旧（返回 unknown），避免把重建/自建构建误报成落后。
 */
export function compareBuildIds(current: string, latest: string): BuildIdOrder {
  if (!isCanonicalBuildId(current) || !isCanonicalBuildId(latest)) return 'unknown'
  if (current === latest) return 'same'
  const currentTime = current.slice(0, 14)
  const latestTime = latest.slice(0, 14)
  if (currentTime < latestTime) return 'older'
  if (currentTime > latestTime) return 'newer'
  return 'unknown'
}
