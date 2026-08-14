import { z } from 'zod'
export type DaemonClientErrorCode =
  | 'DaemonTimeout'
  | 'ComputerOffline'
  | 'InvalidDaemonResponse'
  | 'DaemonRpcError'
export class DaemonClientError extends Error {
  constructor(
    public readonly code: DaemonClientErrorCode,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
  }
}
const healthResponse = z.object({ ok: z.literal(true), computerId: z.string() }).strict()
const ensureResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted'), lastStatus: z.literal('preparing') }).strict(),
  z
    .object({ status: z.literal('already_exists'), lastStatus: z.enum(['idle', 'turn_running']) })
    .strict(),
])
const stopResponse = z.object({ status: z.enum(['stopped', 'already_stopped']) }).strict(),
  acceptedResponse = z.object({ status: z.literal('accepted') }).strict(),
  objectResponse = z.record(z.string(), z.unknown()),
  errorResponse = z
    .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
    .strict()
export class DaemonClient {
  private readonly timeoutMs: number
  private readonly fetcher: typeof fetch
  constructor(options: { timeoutMs?: number; fetch?: typeof fetch } = {}) {
    this.timeoutMs = options.timeoutMs ?? 5000
    this.fetcher = options.fetch ?? fetch
  }
  health(e: string, c: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'computer/health', { computerId: c }, healthResponse, r, signal)
  }
  ensure(
    e: string,
    b: { sessionId: string; taskId: string; agentId: string },
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(e, 'session/ensure', b, ensureResponse, r, signal)
  }
  stop(e: string, b: { sessionId: string; reason: string }, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/stop', b, stopResponse, r, signal)
  }
  eventsAvailable(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/eventsAvailable', { sessionId: s }, acceptedResponse, r, signal)
  }
  messages(e: string, s: string, afterSeq: number, r: string, signal?: AbortSignal) {
    return this.call(
      e,
      'session/messages',
      { sessionId: s, afterSeq, limit: 1000 },
      z.object({
        events: z.array(z.unknown()),
        nextCursor: z.number().int().nonnegative(),
        hasMore: z.boolean(),
      }),
      r,
      signal,
    )
  }
  cleanup(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(
      e,
      'session/cleanup',
      { sessionId: s },
      z.object({ status: z.literal('cleaned') }).strict(),
      r,
      signal,
    )
  }
  close(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/close', { sessionId: s }, objectResponse, r, signal)
  }
  status(e: string, sessionIds: string[] | undefined, r: string, signal?: AbortSignal) {
    const status = z
      .object({
        sessionId: z.string(),
        runtimePresent: z.boolean(),
        lastStatus: z.enum(['not_running', 'preparing', 'idle', 'turn_running', 'ended', 'failed']),
        endedAt: z.number().optional(),
        endedReason: z.string().optional(),
      })
      .strict()
    return this.call(
      e,
      'session/status',
      sessionIds ? { sessionIds: sessionIds } : {},
      z.object({ sessions: z.array(status) }).strict(),
      r,
      signal,
    )
  }
  abandon(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/abandon', { sessionId: s }, objectResponse, r, signal)
  }
  transient<T>(
    endpoint: string,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    return this.call(endpoint, action, body, schema, requestId, signal, timeoutMs)
  }
  private async call<T>(
    endpoint: string,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    externalSignal?: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await this.fetcher(`${endpoint.replace(/\/+$/, '')}/api/daemon/${action}`, {
        method: 'POST',
        redirect: 'error',
        signal: externalSignal
          ? AbortSignal.any([controller.signal, externalSignal])
          : controller.signal,
        headers: { 'content-type': 'application/json', 'x-request-id': requestId },
        body: JSON.stringify(body),
      })
    } catch (error) {
      if (controller.signal.aborted)
        throw new DaemonClientError('DaemonTimeout', 'Daemon request timed out')
      throw new DaemonClientError('ComputerOffline', 'Daemon is unreachable', {
        cause: String(error),
      })
    } finally {
      clearTimeout(timer)
    }
    let json: unknown
    try {
      json = await response.json()
    } catch {
      throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned invalid JSON')
    }
    if (!response.ok) {
      const p = errorResponse.safeParse(json)
      if (!p.success)
        throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned an invalid error')
      throw new DaemonClientError('DaemonRpcError', p.data.message, {
        status: response.status,
        ...p.data,
      })
    }
    const p = schema.safeParse(json)
    if (!p.success)
      throw new DaemonClientError(
        'InvalidDaemonResponse',
        'Daemon returned an invalid success response',
      )
    return p.data
  }
}
