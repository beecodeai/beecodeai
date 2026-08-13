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
const healthResponse = z.object({ ok: z.literal(true), computer_id: z.string() }).strict()
const ensureResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted'), last_status: z.literal('preparing') }).strict(),
  z
    .object({ status: z.literal('already_exists'), last_status: z.enum(['idle', 'turn_running']) })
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
    return this.call(e, 'computer/health', { computer_id: c }, healthResponse, r, signal)
  }
  ensure(
    e: string,
    b: { session_id: string; task_id: string; agent_id: string },
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(e, 'session/ensure', b, ensureResponse, r, signal)
  }
  stop(e: string, b: { session_id: string; reason: string }, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/stop', b, stopResponse, r, signal)
  }
  eventsAvailable(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/events-available', { session_id: s }, acceptedResponse, r, signal)
  }
  close(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/close', { session_id: s }, objectResponse, r, signal)
  }
  status(e: string, sessionIds: string[] | undefined, r: string, signal?: AbortSignal) {
    const status = z
      .object({
        session_id: z.string(),
        runtime_present: z.boolean(),
        last_status: z.enum([
          'not_running',
          'preparing',
          'idle',
          'turn_running',
          'ended',
          'failed',
        ]),
        ended_at: z.number().optional(),
        ended_reason: z.string().optional(),
      })
      .strict()
    return this.call(
      e,
      'session/status',
      sessionIds ? { session_ids: sessionIds } : {},
      z.object({ sessions: z.array(status) }).strict(),
      r,
      signal,
    )
  }
  abandon(e: string, s: string, r: string, signal?: AbortSignal) {
    return this.call(e, 'session/abandon', { session_id: s }, objectResponse, r, signal)
  }
  transient<T>(
    endpoint: string,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    signal?: AbortSignal,
  ) {
    return this.call(endpoint, action, body, schema, requestId, signal)
  }
  private async call<T>(
    endpoint: string,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), this.timeoutMs)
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
