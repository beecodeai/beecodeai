import { AcceptanceUnavailableError } from './acceptance-errors.mjs'

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

export async function readRuntimeInfoWithConvergence(
  client,
  computerId,
  { timeoutMs = 45_000, intervalMs = 250, now = Date.now, wait = delay } = {},
) {
  const deadline = now() + timeoutMs
  for (;;) {
    try {
      return await client.runtimeInfo(computerId)
    } catch (error) {
      if (error?.code !== 'OutcomeUnknown') throw error
      if (now() >= deadline) {
        throw new AcceptanceUnavailableError(
          'Runtime inventory read did not converge before the acceptance deadline',
          { cause: error },
        )
      }
      await wait(intervalMs)
    }
  }
}
