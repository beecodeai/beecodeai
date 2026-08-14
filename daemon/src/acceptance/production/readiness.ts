const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface ServerHealth {
  service: 'beecodeai-server'
  version: string
  ready: true
}

function parseServerHealth(value: unknown): ServerHealth | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (Object.keys(value).sort().join(',') !== 'ready,service,version') return null
  const health = value as Record<string, unknown>
  if (health.service !== 'beecodeai-server' || health.ready !== true) return null
  if (typeof health.version !== 'string' || health.version.length === 0) return null
  return health as unknown as ServerHealth
}

export async function waitForServerReady(
  baseUrl: string,
  {
    fetchImpl = fetch,
    deadlineMs = 30_000,
    pollMs = 100,
  }: { fetchImpl?: typeof fetch; deadlineMs?: number; pollMs?: number } = {},
): Promise<ServerHealth> {
  const deadline = Date.now() + deadlineMs
  let lastError = new Error('Server readiness deadline exceeded')
  do {
    try {
      const response = await fetchImpl(`${baseUrl}/api/server/health`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      if (response.ok) {
        const parsed = parseServerHealth(await response.json())
        if (parsed) return parsed
      }
      lastError = new Error('Server readiness response is not canonical')
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
    await sleep(pollMs)
  } while (Date.now() < deadline)
  throw new Error(`Server readiness deadline exceeded: ${lastError.message}`)
}
