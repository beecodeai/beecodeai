export function acceptancePostgresFact(
  error: unknown,
  key: 'code' | 'constraint',
): string | undefined {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    const record = current as Record<string, unknown>
    if (typeof record[key] === 'string') return record[key]
    current = 'cause' in current ? current.cause : undefined
  }
  return undefined
}
