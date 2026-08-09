/** Merge the finalized Worker process environment with call-specific values. */
export function mergeEnv(incomingEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...(incomingEnv ?? {}) }
}
