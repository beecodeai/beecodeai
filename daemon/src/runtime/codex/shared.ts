const CODEX_PROVIDER_ENV_KEYS = new Set([
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENAI_MODEL_CONTEXT_WINDOW',
  'OPENAI_MODEL_REASONING_EFFORT',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
])

/** Keeps daemon/outer-session provider configuration out of the Codex Worker tree. */
export function stripCodexProviderEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !CODEX_PROVIDER_ENV_KEYS.has(key)),
  )
}
