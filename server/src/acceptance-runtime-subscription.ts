import type {
  AcceptanceScenarioProductClient,
  AcceptanceScenarioSubscriptionOptions,
} from './acceptance-runtime-scenario-contract.js'

function isMessageStorePending(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as Error & { code?: unknown }).code === 'MessageStoreNotFound'
  )
}

export async function subscribeAcceptanceSessionWhenReady(
  client: AcceptanceScenarioProductClient,
  input: Parameters<AcceptanceScenarioProductClient['subscribeSession']>[0],
  options: AcceptanceScenarioSubscriptionOptions,
) {
  const deadline = options.now() + options.timeoutMs
  while (true) {
    input.signal?.throwIfAborted()
    try {
      return await client.subscribeSession(input)
    } catch (error) {
      if (!isMessageStorePending(error) || options.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, options.pollMs))
    }
  }
}
