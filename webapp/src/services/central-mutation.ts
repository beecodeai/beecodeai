export function isOutcomeUnknown(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false
  const code = String(error.code)
  return code === 'OutcomeUnknown' || code === 'Timeout' || code === 'NetworkError'
}

export async function executeCentralMutation<T>(input: {
  mutate: () => Promise<T>
  reconcile: () => Promise<unknown>
}): Promise<T> {
  try {
    return await input.mutate()
  } catch (error) {
    if (isOutcomeUnknown(error)) await input.reconcile()
    throw error
  }
}
