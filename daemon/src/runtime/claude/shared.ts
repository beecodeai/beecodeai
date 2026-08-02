const CLAUDE_PROVIDER_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
])

/** Keeps host provider credentials out of the Worker process environment. */
export function stripClaudeProviderEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !CLAUDE_PROVIDER_ENV_KEYS.has(key)),
  )
}
