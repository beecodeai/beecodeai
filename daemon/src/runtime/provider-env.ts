/**
 * Product provider environment keys.
 *
 * Provider config reaches a Runtime only through the session provider envelope
 * (providerEnv) and the per-runtime adapters. When a runtime starts in builtin
 * mode (no product Provider) the Worker must not leak host-level provider
 * variables from the daemon login environment into the engine, otherwise the
 * engine would read a provider that the user never selected.
 *
 * DEEPSEEK_* is intentionally NOT stripped: DeepSeek Harness reads its own
 * account/API-key configuration (DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL) from the
 * inherited environment in builtin mode.
 */
const PRODUCT_PROVIDER_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENAI_MODEL_CONTEXT_WINDOW',
  'OPENAI_MODEL_REASONING_EFFORT',
  'CODEX_API_KEY',
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_BASE_URL',
  'CODEBUDDY_MODEL',
  'KIMI_API_KEY',
  'KIMI_BASE_URL',
  'KIMI_MODEL',
  'KIMI_MODEL_PROVIDER_TYPE',
  'KIMI_MODEL_API_KEY',
  'KIMI_MODEL_BASE_URL',
  'KIMI_MODEL_NAME',
  'GOOSE_PROVIDER',
  'GOOSE_MODEL',
  'DSH_BEECODEAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_MODEL',
])

/** Removes product provider variables from an inherited environment. */
export function stripRuntimeProviderEnv(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !PRODUCT_PROVIDER_ENV_KEYS.has(key) && !key.startsWith('AGY_LLM_GATEWAY_'),
    ),
  )
}
