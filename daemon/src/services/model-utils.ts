/**
 * 模型配置共享工具 — parseModelWithContextWindow + resolveProviderModelInfo
 *
 * 所有 Runtime 共用，确保 model name 格式处理一致。
 * - Codex/OpenCode Server/OpenCode Runtime 都用 parseModelWithContextWindow 剥离 [1m] 后缀
 * - OpenCode Server + OpenCode Runtime 共用 resolveProviderModelInfo 判断 provider format
 *   和取对应 modelID，保证 server/client 双端一致
 */

/**
 * Suffix-to-token multiplier for context-length suffixes.
 * 1k = 1000, 1m = 1,000,000 (decimal, per Boss).
 */
const SUFFIX_MULTIPLIERS: Record<string, number> = { k: 1000, m: 1000 * 1000 }

const MODEL_SUFFIX_RE = /\[([\d.]+)([km])\]$/i

export interface ParsedModelName {
  /** Clean model name with [context] suffix stripped */
  clean: string
  /** Context window size in tokens, undefined if no suffix or invalid suffix */
  contextWindow: number | undefined
}

/**
 * Parse a model name with optional context-length suffix like [1m] or [128k].
 * Returns the clean model name and the context window size in tokens.
 *
 * Examples:
 *   "mimo-v2.5-pro[1m]"     → { clean: "mimo-v2.5-pro",     contextWindow: 1000000 }
 *   "deepseek-v4-pro[128k]" → { clean: "deepseek-v4-pro",   contextWindow: 128000  }
 *   "gpt-5.5"               → { clean: "gpt-5.5",           contextWindow: undefined }
 *   "model[abc]"             → { clean: "model[abc]",       contextWindow: undefined }
 */
export function parseModelWithContextWindow(raw: string | undefined): ParsedModelName | undefined {
  if (!raw) return undefined
  const match = raw.match(MODEL_SUFFIX_RE)
  if (!match) return { clean: raw, contextWindow: undefined }
  const value = Number.parseFloat(match[1]!)
  const unit = match[2]!.toLowerCase()
  const multiplier = SUFFIX_MULTIPLIERS[unit]
  if (!multiplier || Number.isNaN(value)) return { clean: raw, contextWindow: undefined }
  return {
    clean: raw.slice(0, match.index).trim(),
    contextWindow: Math.round(value * multiplier),
  }
}

/** Provider format: Anthropic-compatible or OpenAI-compatible */
export type ProviderFormat = 'anthropic' | 'openai'

export interface ResolvedModelInfo {
  /** Which format this provider uses */
  format: ProviderFormat
  /** Clean model ID (no [1m] suffix, no provider prefix) */
  modelID: string
  /** Original parsed result with context window */
  parsed: ParsedModelName
}

/**
 * Resolve provider format and model ID from a provider's env.
 *
 * Used by both OpenCode Server (buildOpencodeProviderFromEnv) and OpenCode Runtime
 * (createSession) to ensure format judgment and modelID extraction are consistent.
 *
 * Priority:
 *   1. ANTHROPIC_AUTH_TOKEN present → anthropic format, modelID from ANTHROPIC_MODEL
 *   2. OPENAI_API_KEY present → openai format, modelID from OPENAI_MODEL
 *   3. Neither → returns undefined (skip this provider)
 */
export function resolveProviderModelInfo(
  env: Record<string, string>,
): ResolvedModelInfo | undefined {
  // --- Anthropic path ---
  const anthropicApiKey = env.ANTHROPIC_AUTH_TOKEN
  if (anthropicApiKey) {
    const modelRaw = env.ANTHROPIC_MODEL
    if (!env.ANTHROPIC_BASE_URL) {
      console.warn('[model-utils] ANTHROPIC_AUTH_TOKEN present but no ANTHROPIC_BASE_URL, skipping')
      return undefined
    }
    if (!modelRaw) {
      console.warn('[model-utils] ANTHROPIC_AUTH_TOKEN present but no ANTHROPIC_MODEL, skipping')
      return undefined
    }
    const parsed = parseModelWithContextWindow(modelRaw)
    if (!parsed) return undefined
    return { format: 'anthropic', modelID: parsed.clean, parsed }
  }

  // --- OpenAI path ---
  const openaiApiKey = env.OPENAI_API_KEY
  if (openaiApiKey) {
    const modelRaw = env.OPENAI_MODEL
    if (!env.OPENAI_BASE_URL) {
      console.warn('[model-utils] OPENAI_API_KEY present but no OPENAI_BASE_URL, skipping')
      return undefined
    }
    if (!modelRaw) {
      console.warn('[model-utils] OPENAI_API_KEY present but no OPENAI_MODEL, skipping')
      return undefined
    }
    const parsed = parseModelWithContextWindow(modelRaw)
    if (!parsed) return undefined
    return { format: 'openai', modelID: parsed.clean, parsed }
  }

  return undefined
}
