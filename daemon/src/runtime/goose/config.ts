import { type ParsedModelName, parseModelWithContextWindow } from '../../services/model-utils'
import type { GooseConfig } from './client-connection'

/**
 * Goose caps models missing from its canonical catalog at 4,096 output tokens,
 * and thinking tokens count against that budget, so reasoning models exhaust
 * it before emitting any answer text (task 43288). Goose requires a concrete
 * value, so pass 65,536 — the providers' own default output budget (Zhipu GLM
 * default, Anthropic Sonnet max) — for every model.
 */
const GOOSE_MAX_OUTPUT_TOKENS = 65_536

/** Shared goose env overrides derived from the parsed model name. */
function gooseLimitEnv(parsed: ParsedModelName): Record<string, string> {
  return {
    GOOSE_MAX_TOKENS: String(GOOSE_MAX_OUTPUT_TOKENS),
    ...(parsed.contextWindow === undefined
      ? {}
      : { GOOSE_CONTEXT_LIMIT: String(parsed.contextWindow) }),
  }
}

/**
 * 会话级调优环境，与 provider 无关（内置模式同样下发）：
 * - GOOSE_AUTO_COMPACT_THRESHOLD 是 0-1 的触发分数，daemon 配置是 0-100 百分比；
 * - GOOSE_THINKING_EFFORT 直接透传 daemon 解析后的推理强度。
 */
export function resolveGooseSessionEnv(options: {
  contextCompactionPercent?: number | null
  reasoningEffort?: string
}): Record<string, string> {
  return {
    ...(options.contextCompactionPercent != null
      ? { GOOSE_AUTO_COMPACT_THRESHOLD: String(options.contextCompactionPercent / 100) }
      : {}),
    ...(options.reasoningEffort ? { GOOSE_THINKING_EFFORT: options.reasoningEffort } : {}),
  }
}

/** Maps the daemon provider envelope to Goose's provider-specific environment. */
export function mapGooseProviderEnv(providerEnv: Record<string, string>): GooseConfig {
  // Builtin mode: no product provider env; goose reads its own configured provider.
  if (Object.keys(providerEnv).length === 0) return { env: {} }
  const anthropicKey = providerEnv.ANTHROPIC_AUTH_TOKEN?.trim()
  if (anthropicKey) {
    const modelRaw = providerEnv.ANTHROPIC_MODEL
    if (!modelRaw) throw new Error('GooseRuntime: ANTHROPIC_MODEL is required')
    const parsed = parseModelWithContextWindow(modelRaw)
    if (!parsed) throw new Error('GooseRuntime: failed to parse ANTHROPIC_MODEL')
    const baseURL = providerEnv.ANTHROPIC_BASE_URL?.trim()
    if (!baseURL) throw new Error('GooseRuntime: ANTHROPIC_BASE_URL is required')
    return {
      provider: 'anthropic',
      model: parsed.clean,
      env: {
        ANTHROPIC_API_KEY: anthropicKey,
        ANTHROPIC_HOST: baseURL,
        ...gooseLimitEnv(parsed),
      },
    }
  }

  const openaiKey = providerEnv.OPENAI_API_KEY?.trim()
  if (openaiKey) {
    const modelRaw = providerEnv.OPENAI_MODEL
    if (!modelRaw) throw new Error('GooseRuntime: OPENAI_MODEL is required')
    const parsed = parseModelWithContextWindow(modelRaw)
    if (!parsed) throw new Error('GooseRuntime: failed to parse OPENAI_MODEL')
    const baseURL = providerEnv.OPENAI_BASE_URL?.trim()
    if (!baseURL) throw new Error('GooseRuntime: OPENAI_BASE_URL is required')
    return {
      provider: 'openai',
      model: parsed.clean,
      env: {
        OPENAI_API_KEY: openaiKey,
        OPENAI_HOST: normalizeGooseOpenAiHost(baseURL),
        ...gooseLimitEnv(parsed),
      },
    }
  }

  throw new Error(
    'GooseRuntime: no valid provider config found. Set ANTHROPIC_AUTH_TOKEN or OPENAI_API_KEY in provider env.',
  )
}

function normalizeGooseOpenAiHost(baseURL: string): string {
  return baseURL.replace(/\/v1\/?$/u, '')
}

export async function getGooseVersion(): Promise<string | undefined> {
  const { resolveExternalProduct } = await import('../external-product')
  const { extractSemver } = await import('../version-utils')
  return extractSemver((await resolveExternalProduct('goose'))?.version)
}
