/**
 * Agent 表单的上下文压缩阈值计算：纯函数，不依赖 React 与页面状态。
 *
 * 窗口与阈值用 tokens / 百分比表示；不同 runtime 的窗口下限规则见各函数注释。
 */
import type { ContextCompactionCapability } from '@/lib/schemas/runtime-api'

/** 上下文窗口的展示：1M、700K、262K。 */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000
    return `${Number.isInteger(value) ? value : value.toFixed(1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

/** 阈值说明：上下文窗口 262K，约 157K 时自动压缩。 */
function formatContextSummary(windowTokens: number, percent: number): string {
  return `上下文窗口 ${formatTokenCount(windowTokens)}，约 ${formatTokenCount(
    Math.floor((windowTokens * percent) / 100),
  )} 时自动压缩`
}

interface CompactionBounds {
  min: number
  max: number
  defaultValue: number
  effectiveWindow: number | null
}

export function resolveCompactionBounds(
  runtimeType: string,
  cap: Extract<ContextCompactionCapability, { supported: true }>,
  windowTokens: number | null,
): CompactionBounds | null {
  let max =
    windowTokens === null
      ? (cap.maxPercentWithoutWindow ?? cap.maxPercent)
      : Math.min(cap.maxPercent, cap.maxEffectivePercent)
  if (
    windowTokens !== null &&
    cap.maxEffectiveReserveTokens !== null &&
    windowTokens > cap.maxEffectiveReserveTokens
  ) {
    max = Math.min(
      max,
      Math.floor(((windowTokens - cap.maxEffectiveReserveTokens) / windowTokens) * 100),
    )
  }
  let min = cap.minPercent
  if (runtimeType === 'claude') {
    min =
      windowTokens === null
        ? 34
        : Math.max(30, Math.ceil(((100_000 - 33_000) / windowTokens) * 100))
  } else if (runtimeType === 'codebuddy') {
    min =
      windowTokens === null ? 35 : Math.max(30, Math.ceil(((100_000 * 0.7) / windowTokens) * 100))
  }
  // 窗口低于 autoCompactWindow 100K 下限时，min 会大于 max：没有可生效区间，隐藏阈值，避免 UI 与实际不一致。
  if (min > max) return null
  const defaultValue = Math.min(Math.max(cap.defaultPercent, min), max)
  let effectiveWindow = windowTokens
  if (windowTokens !== null && runtimeType === 'goose') {
    effectiveWindow = Math.min(windowTokens, cap.effectiveWindowLimitTokens ?? windowTokens)
  } else if (windowTokens !== null && runtimeType === 'claude') {
    effectiveWindow = Math.min(
      Math.max(100_000, Math.floor((windowTokens * defaultValue) / 100) + 33_000),
      1_000_000,
    )
  } else if (windowTokens !== null && runtimeType === 'codebuddy') {
    effectiveWindow = Math.min(
      Math.max(Math.floor((windowTokens * defaultValue) / 70), 100_000),
      1_000_000,
    )
  }
  return { min, max, defaultValue, effectiveWindow }
}

export function normalizeCompactionPercent(
  raw: number | null,
  bounds: CompactionBounds | null,
): number | null {
  if (raw === null || !bounds) return null
  if (raw < 30 || raw > 90) return null
  return Math.min(Math.max(raw, bounds.min), bounds.max)
}

export function formatCompactionSummary(
  runtimeType: string,
  windowTokens: number,
  percent: number,
  effectiveWindow: number,
): string {
  // Goose 的模型标称 1M，但本会话实际窗口 225K；CodeBuddy 超过 1M 会被引擎压到 1M。
  // 其他 runtime 用模型/声明窗口，和用户对模型窗口的直觉一致。
  const displayWindow =
    runtimeType === 'goose' || (runtimeType === 'codebuddy' && windowTokens > 1_000_000)
      ? effectiveWindow
      : windowTokens
  return formatContextSummary(displayWindow, percent)
}
