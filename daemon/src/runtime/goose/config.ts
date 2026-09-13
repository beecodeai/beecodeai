import { type ParsedModelName, parseModelWithContextWindow } from '../../services/model-utils'
import type { GooseConfig } from './client-connection'

/**
 * Goose caps models missing from its canonical catalog at 4,096 output tokens,
 * and thinking tokens count against that budget, so reasoning models exhaust
 * it before emitting any answer text.
 *
 * GOOSE_MAX_TOKENS is a global default that Goose applies BEFORE its per-model
 * catalog limits, so a blanket value would override catalog limits for
 * lower-cap models and turn valid requests into provider rejections. Only
 * inject it for model families we know need a large budget and can absorb it.
 */
const GOOSE_HIGH_OUTPUT_MODEL_RE = /^glm-5/u
const GOOSE_MAX_OUTPUT_TOKENS = 65_536

/** Shared goose env overrides derived from the parsed model name. */
function gooseLimitEnv(parsed: ParsedModelName): Record<string, string> {
  return {
    ...(GOOSE_HIGH_OUTPUT_MODEL_RE.test(parsed.clean)
      ? { GOOSE_MAX_TOKENS: String(GOOSE_MAX_OUTPUT_TOKENS) }
      : {}),
    ...(parsed.contextWindow === undefined
      ? {}
      : { GOOSE_CONTEXT_LIMIT: String(parsed.contextWindow) }),
  }
}

/** Maps the daemon provider envelope to Goose's provider-specific environment. */
export function mapGooseProviderEnv(providerEnv: Record<string, string>): GooseConfig {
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
  return (await resolveExternalProduct('goose'))?.version
}
