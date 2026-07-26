import { z } from 'zod'

const PromptResultSchema = z.discriminatedUnion('disposition', [
  z.object({ disposition: z.literal('started-turn') }).strict(),
  z.object({ disposition: z.literal('steered-turn') }).strict(),
  z
    .object({
      disposition: z.literal('dropped'),
      reason: z.enum(['session-closing', 'session-dead']),
    })
    .strict(),
  z.object({ disposition: z.literal('failed'), reason: z.string() }).strict(),
])

const ContextUsageSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      level: z.enum(['full', 'basic']),
      usage: z
        .object({ totalTokens: z.number(), maxTokens: z.number(), percentage: z.number() })
        .passthrough(),
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      reason: z.enum(['sdk_not_supported', 'no_data']),
      message: z.string(),
      detail: z.string().optional(),
    })
    .strict(),
])

export interface WorkerHttpClientOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** Strict daemon-side client for the loopback-only Worker control protocol. */
export class WorkerHttpClient {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(
    private readonly baseUrl: string,
    options: WorkerHttpClientOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  async request(path: string, body?: unknown): Promise<unknown> {
    const signal = AbortSignal.timeout(this.timeoutMs)
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`worker ${path} failed with HTTP ${response.status}: ${text}`)
    let parsed: unknown
    try {
      parsed = text === '' ? null : JSON.parse(text)
    } catch {
      throw new Error(`invalid worker response for ${path}: response is not JSON`)
    }
    try {
      if (path === '/input') return PromptResultSchema.parse(parsed)
      if (path === '/contextUsage') return ContextUsageSchema.parse(parsed)
      if (path === '/interrupt') return z.null().parse(parsed)
      return parsed
    } catch (error) {
      throw new Error(
        `invalid worker response for ${path}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}
