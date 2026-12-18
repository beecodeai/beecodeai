import type { ManagedRuntimeType } from './managed-runtime-manifest'

const CONTEXT_COMPACTION_MIN_PERCENT = 30
const CLAUDE_AUTOCOMPACT_BUFFER_TOKENS = 33_000
const CODEBUDDY_COMPACT_THRESHOLD = 0.7
const GOOSE_EFFECTIVE_WINDOW_TOKENS = 225_000
/** Claude/CodeBuddy autoCompactWindow 的引擎下限；低于它会被 clamp。 */
const AUTO_COMPACT_WINDOW_MIN_TOKENS = 100_000

export interface ContextCompactionCapability {
  supported: boolean
  defaultPercent: number
  minPercent: number
  maxPercent: number
  maxEffectivePercent: number
  maxEffectiveReserveTokens: number | null
  effectiveWindowLimitTokens: number | null
  maxPercentWithoutWindow: number | null
  requiresContextWindow: boolean
}

const CAPS: Record<ManagedRuntimeType, ContextCompactionCapability> = {
  deepseekharness: {
    supported: true,
    defaultPercent: 60,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: 90,
    requiresContextWindow: false,
  },
  claude: {
    supported: true,
    defaultPercent: 80,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: CLAUDE_AUTOCOMPACT_BUFFER_TOKENS,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: 80,
    requiresContextWindow: false,
  },
  codebuddy: {
    supported: true,
    defaultPercent: 70,
    minPercent: 30,
    maxPercent: 70,
    maxEffectivePercent: 70,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: 70,
    requiresContextWindow: false,
  },
  codex: {
    supported: true,
    defaultPercent: 70,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: null,
    requiresContextWindow: true,
  },
  opencode: {
    supported: true,
    defaultPercent: 80,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: null,
    requiresContextWindow: true,
  },
  mimocode: {
    supported: true,
    defaultPercent: 80,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: null,
    requiresContextWindow: true,
  },
  qwencode: {
    supported: true,
    defaultPercent: 80,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: 90,
    requiresContextWindow: false,
  },
  pi: {
    supported: true,
    defaultPercent: 80,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: null,
    requiresContextWindow: true,
  },
  goose: {
    supported: true,
    defaultPercent: 80,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: GOOSE_EFFECTIVE_WINDOW_TOKENS,
    maxPercentWithoutWindow: null,
    requiresContextWindow: true,
  },
  antigravity: {
    supported: false,
    defaultPercent: 0,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: null,
    requiresContextWindow: false,
  },
  kimicode: {
    supported: false,
    defaultPercent: 0,
    minPercent: 30,
    maxPercent: 90,
    maxEffectivePercent: 90,
    maxEffectiveReserveTokens: null,
    effectiveWindowLimitTokens: null,
    maxPercentWithoutWindow: null,
    requiresContextWindow: false,
  },
}

export function getContextCompactionCapability(
  runtimeType: ManagedRuntimeType,
): ContextCompactionCapability {
  return CAPS[runtimeType]
}

export function resolveCustomMaxPercent(
  runtimeType: ManagedRuntimeType,
  windowTokens: number | null | undefined,
): number | null {
  const cap = getContextCompactionCapability(runtimeType)
  if (!cap.supported) return null
  if (windowTokens == null) return cap.maxPercentWithoutWindow
  let max = Math.min(cap.maxPercent, cap.maxEffectivePercent)
  if (cap.maxEffectiveReserveTokens != null && windowTokens > cap.maxEffectiveReserveTokens) {
    max = Math.min(
      max,
      Math.floor(((windowTokens - cap.maxEffectiveReserveTokens) / windowTokens) * 100),
    )
  }
  return Math.max(0, Math.floor(max))
}

/**
 * Claude/CodeBuddy 的 autoCompactWindow 有 100K 下限，低于该窗口的百分比会被
 * 引擎抬高；滑块从引擎真实可生效的下限开始，避免 UI 输入 30、实际 33.5。
 */
export function resolveCustomMinPercent(
  runtimeType: ManagedRuntimeType,
  windowTokens: number | null | undefined,
): number {
  const cap = getContextCompactionCapability(runtimeType)
  if (!cap.supported) return CONTEXT_COMPACTION_MIN_PERCENT
  if (windowTokens == null) {
    if (runtimeType === 'claude') return 34
    if (runtimeType === 'codebuddy') return 35
    return CONTEXT_COMPACTION_MIN_PERCENT
  }
  if (runtimeType === 'claude') {
    return Math.max(
      CONTEXT_COMPACTION_MIN_PERCENT,
      Math.ceil(
        ((AUTO_COMPACT_WINDOW_MIN_TOKENS - CLAUDE_AUTOCOMPACT_BUFFER_TOKENS) / windowTokens) * 100,
      ),
    )
  }
  if (runtimeType === 'codebuddy') {
    return Math.max(
      CONTEXT_COMPACTION_MIN_PERCENT,
      Math.ceil(
        ((AUTO_COMPACT_WINDOW_MIN_TOKENS * CODEBUDDY_COMPACT_THRESHOLD) / windowTokens) * 100,
      ),
    )
  }
  return CONTEXT_COMPACTION_MIN_PERCENT
}

export function resolveContextCompactionPercent(
  runtimeType: ManagedRuntimeType,
  configured: number | null | undefined,
  windowTokens: number | null | undefined,
): number | null {
  const cap = getContextCompactionCapability(runtimeType)
  if (!cap.supported) return null
  if (cap.requiresContextWindow && windowTokens == null) return null
  const max = resolveCustomMaxPercent(runtimeType, windowTokens)
  if (max == null) return null
  const min = resolveCustomMinPercent(runtimeType, windowTokens)
  if (min > max) return null
  const value = configured ?? cap.defaultPercent
  return Math.min(Math.max(value, min), max)
}

/** Claude 的有效窗口：autoCompactWindow = 触发 + 33K buffer。 */
export function resolveClaudeAutoCompactWindow(windowTokens: number, percent: number): number {
  return Math.min(
    Math.max(
      Math.floor((windowTokens * percent) / 100) + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS,
      AUTO_COMPACT_WINDOW_MIN_TOKENS,
    ),
    1_000_000,
  )
}

/** CodeBuddy 的 autoCompactWindow：默认触发 = autoWindow × 70%。 */
export function resolveCodeBuddyAutoCompactWindow(windowTokens: number, percent: number): number {
  return Math.min(
    Math.max(
      Math.floor((windowTokens * percent) / 100 / CODEBUDDY_COMPACT_THRESHOLD),
      AUTO_COMPACT_WINDOW_MIN_TOKENS,
    ),
    1_000_000,
  )
}

/** OpenCode/MiMo 的 compact buffer：新版 percentage；当前版本 reserved tokens。 */
export function resolveOpenCodeCompactionBuffer(
  windowTokens: number,
  percent: number,
): { bufferPercent: number; reservedTokens: number } {
  const bufferPercent = 100 - percent
  return {
    bufferPercent,
    reservedTokens: Math.floor((windowTokens * bufferPercent) / 100),
  }
}
