import { supportsInstallVersion } from './engine-install-catalog'
import { compareSemver, extractSemver } from './version-utils'

/**
 * 云端下发的引擎策略（manifest.engines）：只有顺序与兼容范围。
 *
 * 排序只在 daemon 一处实现：manage / engines / status 三个视图都走这里，
 * 电脑详情、首跑页、Agent 表单看到的顺序一致。
 * 兼容范围只对「能指定版本」的引擎生效（catalog 决定），其它引擎保持现状。
 */

export interface EngineCompatInput {
  min?: string | null
  max?: string | null
}

export interface EngineCompat {
  min: string | null
  max: string | null
}

export interface EnginePolicyEntry {
  type: string
  order?: number | null
  compat?: EngineCompatInput | null
}

export interface EnginePolicy {
  /** order 升序在前；同序、缺 order、未列出的保持本地顺序（稳定排序）。 */
  order<T extends { type: string }>(items: readonly T[]): T[]
  compatFor(type: string): EngineCompat | null
}

function normalizeVersion(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' && extractSemver(trimmed) === trimmed ? trimmed : null
}

/** 非法值、min > max 一律按「不受限」处理（44871 消费方兜底）。 */
export function normalizeCompat(value: EngineCompatInput | null | undefined): EngineCompat | null {
  if (value === null || value === undefined) return null
  const min = value.min ?? null
  const max = value.max ?? null
  if (min !== null && normalizeVersion(min) === null) return null
  if (max !== null && normalizeVersion(max) === null) return null
  const normalizedMin = min === null ? null : normalizeVersion(min)
  const normalizedMax = max === null ? null : normalizeVersion(max)
  if (normalizedMin === null && normalizedMax === null) return null
  if (
    normalizedMin !== null &&
    normalizedMax !== null &&
    compareSemver(normalizedMin, normalizedMax) > 0
  ) {
    return null
  }
  return { min: normalizedMin, max: normalizedMax }
}

export function buildEnginePolicy(entries: readonly EnginePolicyEntry[] | undefined): EnginePolicy {
  const byType = new Map<string, { order: number | null; compat: EngineCompat | null }>()
  for (const entry of entries ?? []) {
    if (byType.has(entry.type)) continue
    byType.set(entry.type, {
      order: Number.isInteger(entry.order) ? (entry.order as number) : null,
      compat: normalizeCompat(entry.compat),
    })
  }
  return {
    order(items) {
      return [...items].sort((left, right) => {
        const leftOrder = byType.get(left.type)?.order ?? null
        const rightOrder = byType.get(right.type)?.order ?? null
        if (leftOrder !== null && rightOrder !== null) return leftOrder - rightOrder
        if (leftOrder !== null) return -1
        if (rightOrder !== null) return 1
        return 0
      })
    },
    compatFor(type) {
      return byType.get(type)?.compat ?? null
    },
  }
}

/**
 * 安装/升级目标版本：只有 catalog 支持指定版本的引擎才受 compat.max 约束。
 * 返回 null = 不受限，按现状（latest / next / 钉死版本）。
 */
export function compatMaxFor(
  compat: EngineCompatInput | null | undefined,
  type: string,
  platform: NodeJS.Platform,
): string | null {
  const normalized = normalizeCompat(compat)
  if (normalized === null || normalized.max === null) return null
  return supportsInstallVersion(type, platform) ? normalized.max : null
}
