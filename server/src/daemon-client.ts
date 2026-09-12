import { z } from 'zod'
import { sessionStatusResponse } from './transient-schemas.js'
export type DaemonClientErrorCode =
  | 'DaemonTimeout'
  | 'ComputerOffline'
  | 'InvalidDaemonResponse'
  | 'DaemonRpcError'
export const DEFAULT_DAEMON_TIMEOUT_MS = 30_000
export class DaemonClientError extends Error {
  constructor(
    public readonly code: DaemonClientErrorCode,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
  }
}
const skillListResponse = z
  .object({
    items: z.array(
      z
        .object({
          name: z.string(),
          title: z.string().nullable(),
          description: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict()
const ensureResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted'), lastStatus: z.literal('preparing') }).strict(),
  z
    .object({
      status: z.literal('already_exists'),
      lastStatus: z.enum(['idle', 'turn_running', 'turn_error']),
    })
    .strict(),
])
const stopResponse = z.object({ status: z.enum(['stopped', 'already_stopped']) }).strict(),
  acceptedResponse = z.object({ status: z.literal('accepted') }).strict(),
  objectResponse = z.record(z.string(), z.unknown()),
  errorResponse = z.object({
    code: z.string().min(1),
    message: z.string(),
    data: z.unknown().optional(),
  })
export class DaemonClient {
  private readonly timeoutMs: number
  private readonly fetcher: typeof fetch
  private readonly onSuccess: ((endpoint: string) => void) | undefined
  constructor(
    options: {
      timeoutMs?: number
      fetch?: typeof fetch
      onSuccess?: (endpoint: string) => void
    } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS
    this.fetcher = options.fetch ?? fetch
    this.onSuccess = options.onSuccess
  }
  async daemonStatus(
    endpoint: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.fetcher(`${endpoint.replace(/\/+$/, '')}/api/daemon/status`, {
        method: 'GET',
        redirect: 'error',
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        headers: { 'x-request-id': requestId },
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
      const daemonError = errorResponse.safeParse(json)
      if (daemonError.success)
        throw new DaemonClientError('DaemonRpcError', daemonError.data.message, {
          status: response.status,
          ...daemonError.data,
        })
      throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned an invalid error')
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json))
      throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned invalid JSON')
    return json as Record<string, unknown>
  }
  recordSuccess(endpoint: string): void {
    this.onSuccess?.(endpoint.replace(/\/+$/, ''))
  }
  verify(
    endpoint: string,
    computerToken: string,
    body: { computerId: number; instanceId: string },
    requestId: string,
    signal?: AbortSignal,
  ) {
    return this.call(
      endpoint,
      computerToken,
      'computer/verify',
      body,
      z.object({ success: z.literal(true) }).strict(),
      requestId,
      signal,
      this.timeoutMs,
      false,
    )
  }
  ensure(
    e: string,
    token: string,
    b: { sessionId: number; taskId: number; agentId: number },
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(e, token, 'session/ensure', b, ensureResponse, r, signal)
  }
  stop(
    e: string,
    token: string,
    b: { sessionId: number; reason: string },
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(e, token, 'session/stop', b, stopResponse, r, signal)
  }
  eventsAvailable(e: string, token: string, s: number, r: string, signal?: AbortSignal) {
    return this.call(
      e,
      token,
      'session/eventsAvailable',
      { sessionId: s },
      acceptedResponse,
      r,
      signal,
    )
  }
  messages(e: string, token: string, s: number, afterSeq: number, r: string, signal?: AbortSignal) {
    return this.call(
      e,
      token,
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
  close(e: string, token: string, s: number, r: string, signal?: AbortSignal) {
    return this.call(e, token, 'session/close', { sessionId: s }, objectResponse, r, signal)
  }
  status(
    e: string,
    token: string,
    sessionIds: number[] | undefined,
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(
      e,
      token,
      'session/status',
      sessionIds ? { sessionIds: sessionIds } : {},
      sessionStatusResponse,
      r,
      signal,
    )
  }
  abandon(e: string, token: string, s: number, r: string, signal?: AbortSignal) {
    return this.call(e, token, 'session/abandon', { sessionId: s }, objectResponse, r, signal)
  }
  skillList(endpoint: string, token: string, requestId: string) {
    return this.call(endpoint, token, 'skill/list', {}, skillListResponse, requestId)
  }
  transient<T>(
    endpoint: string,
    computerToken: string,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    return this.call(endpoint, computerToken, action, body, schema, requestId, signal, timeoutMs)
  }
  acceptance<T>(
    endpoint: string,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    return this.call(endpoint, undefined, action, body, schema, requestId, signal, timeoutMs)
  }
  async stream(
    endpoint: string,
    computerToken: string,
    action: string,
    body: unknown,
    requestId: string,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.fetcher(`${endpoint.replace(/\/+$/, '')}/api/daemon/${action}`, {
        method: 'POST',
        redirect: 'error',
        signal: externalSignal
          ? AbortSignal.any([controller.signal, externalSignal])
          : controller.signal,
        headers: {
          ...(computerToken ? { authorization: `Computer ${computerToken}` } : {}),
          'content-type': 'application/json',
          'x-request-id': requestId,
        },
        body: JSON.stringify(body),
      })
    } catch (error) {
      if (controller.signal.aborted)
        throw new DaemonClientError('DaemonTimeout', 'Daemon response headers timed out')
      if (externalSignal?.aborted) throw error
      throw new DaemonClientError('ComputerOffline', 'Daemon is unreachable')
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      let json: unknown
      try {
        json = await response.json()
      } catch {
        throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned an invalid error')
      }
      const parsed = errorResponse.safeParse(json)
      if (!parsed.success)
        throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned an invalid error')
      throw new DaemonClientError('DaemonRpcError', parsed.data.message, {
        status: response.status,
        ...parsed.data,
      })
    }
    this.recordSuccess(endpoint)
    return response
  }
  private async call<T>(
    endpoint: string,
    computerToken: string | undefined,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    externalSignal?: AbortSignal,
    timeoutMs = this.timeoutMs,
    recordEvidence = true,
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
        headers: {
          authorization: `Computer ${computerToken}`,
          'content-type': 'application/json',
          'x-request-id': requestId,
        },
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
      const daemonError = errorResponse.safeParse(json)
      if (daemonError.success)
        throw new DaemonClientError('DaemonRpcError', daemonError.data.message, {
          status: response.status,
          ...daemonError.data,
        })
      throw new DaemonClientError('InvalidDaemonResponse', 'Daemon returned an invalid error')
    }
    const p = schema.safeParse(json)
    if (!p.success)
      throw new DaemonClientError(
        'InvalidDaemonResponse',
        'Daemon returned an invalid success response',
      )
    if (recordEvidence) this.recordSuccess(endpoint)
    return p.data
  }
}
