import { z } from 'zod'
import { DAEMON_TUNNEL_AUTHORITY } from './daemon-tunnel.js'
import { sessionStatusResponse } from './transient-schemas.js'
export type DaemonClientErrorCode =
  | 'DaemonTimeout'
  | 'ComputerOffline'
  | 'InvalidDaemonResponse'
  | 'DaemonRpcError'
export const DEFAULT_DAEMON_TIMEOUT_MS = 30_000

/**
 * 电脑端响应异常的唯一安全文案。
 *
 * 原则：错误在源头安全化一次，其余层只透传、不二次过滤。
 * Server 自己检测到 Daemon 响应异常时，在产生 DaemonClientError 的地方就给这句
 * 用户可执行的话；Daemon 自己产生的 message 已经安全，出口原样透传。
 */
export const INVALID_DAEMON_RESPONSE_MESSAGE =
  '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员'

/**
 * 电脑端响应异常：在源头给安全文案，并记录可定位上下文。
 * 只记 computerId/action/异常类别，不记原始 body，避免把敏感内容写进日志。
 */
function invalidDaemonResponse(
  computerId: number,
  action: string,
  detail: 'invalid JSON' | 'invalid error body' | 'invalid success response',
): DaemonClientError {
  console.error(
    `[daemon-client] invalid daemon response computerId=${computerId} action=${action} detail=${detail}`,
  )
  return new DaemonClientError('InvalidDaemonResponse', INVALID_DAEMON_RESPONSE_MESSAGE)
}
export class DaemonClientError extends Error {
  constructor(
    public readonly code: DaemonClientErrorCode,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
  }
}
/**
 * Server→Daemon 传输抽象。生产实现是 DaemonTunnelRegistry（反向隧道），
 * 测试可注入假实现；调用方只按 computerId 寻址，不再持有 endpoint/token。
 */
export interface DaemonTransport {
  fetcherFor(computerId: number): typeof fetch
  isReachable(computerId: number): boolean
  recordSuccess(computerId: number): void
}
/** 隧道内 HTTP/2 伪 authority；真实寻址只走 computerId 内存索引。 */
function daemonUrl(action: string): string {
  return `http://${DAEMON_TUNNEL_AUTHORITY}/api/daemon/${action}`
}
const skillListResponse = z.object({
  items: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullable(),
    }),
  ),
})

// disposition 是必填字段：Daemon 判定当前无工作时返回 noop，Server 跳过 eventsAvailable。
const ensureResponse = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('accepted'),
    lastStatus: z.enum(['preparing', 'idle']),
    disposition: z.enum(['started', 'noop']),
  }),
  z.object({
    status: z.literal('already_exists'),
    lastStatus: z.enum(['idle', 'turn_running', 'turn_error', 'background_running']),
    disposition: z.enum(['started', 'noop']),
  }),
])
const stopResponse = z.object({ status: z.enum(['stopped', 'already_stopped']) }),
  acceptedResponse = z.object({ status: z.literal('accepted') }),
  objectResponse = z.record(z.string(), z.unknown()),
  errorResponse = z.object({
    code: z.string().min(1),
    message: z.string(),
    data: z.unknown().optional(),
  })
export class DaemonClient {
  private readonly timeoutMs: number
  private readonly transport: DaemonTransport
  constructor(options: { timeoutMs?: number; transport: DaemonTransport }) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS
    this.transport = options.transport
  }
  async daemonStatus(
    computerId: number,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.transport.fetcherFor(computerId)(daemonUrl('status'), {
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
      throw invalidDaemonResponse(computerId, 'status', 'invalid JSON')
    }
    if (!response.ok) {
      const daemonError = errorResponse.safeParse(json)
      if (daemonError.success)
        throw new DaemonClientError('DaemonRpcError', daemonError.data.message, {
          status: response.status,
          ...daemonError.data,
        })
      throw invalidDaemonResponse(computerId, 'status', 'invalid error body')
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json))
      throw invalidDaemonResponse(computerId, 'status', 'invalid JSON')
    return json as Record<string, unknown>
  }
  recordSuccess(computerId: number): void {
    this.transport.recordSuccess(computerId)
  }
  verify(
    computerId: number,
    body: { computerId: number; instanceId: string },
    requestId: string,
    signal?: AbortSignal,
  ) {
    return this.call(
      computerId,
      'computer/verify',
      body,
      z.object({ success: z.literal(true) }),
      requestId,
      signal,
      this.timeoutMs,
      false,
    )
  }
  ensure(
    computerId: number,
    b: { sessionId: number; taskId: number; agentId: number; createdAt?: number },
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(computerId, 'session/ensure', b, ensureResponse, r, signal)
  }
  stop(
    computerId: number,
    b: { sessionId: number; reason: string },
    r: string,
    signal?: AbortSignal,
  ) {
    return this.call(computerId, 'session/stop', b, stopResponse, r, signal)
  }
  eventsAvailable(computerId: number, s: number, r: string, signal?: AbortSignal) {
    return this.call(
      computerId,
      'session/eventsAvailable',
      { sessionId: s },
      acceptedResponse,
      r,
      signal,
    )
  }
  messages(computerId: number, s: number, afterSeq: number, r: string, signal?: AbortSignal) {
    return this.call(
      computerId,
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
  close(computerId: number, s: number, r: string, signal?: AbortSignal) {
    return this.call(computerId, 'session/close', { sessionId: s }, objectResponse, r, signal)
  }
  status(computerId: number, sessionIds: number[] | undefined, r: string, signal?: AbortSignal) {
    return this.call(
      computerId,
      'session/status',
      sessionIds ? { sessionIds: sessionIds } : {},
      sessionStatusResponse,
      r,
      signal,
    )
  }
  abandon(computerId: number, s: number, r: string, signal?: AbortSignal) {
    return this.call(computerId, 'session/abandon', { sessionId: s }, objectResponse, r, signal)
  }
  credentialCleanup(computerId: number, taskId: number, credentialId: number, requestId: string) {
    return this.call(
      computerId,
      'session/credentialCleanup',
      { taskId, credentialId },
      z.object({ cleaned: z.number().int().nonnegative() }),
      requestId,
    )
  }

  skillList(computerId: number, requestId: string) {
    return this.call(computerId, 'skill/list', {}, skillListResponse, requestId)
  }
  transient<T>(
    computerId: number,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    return this.call(computerId, action, body, schema, requestId, signal, timeoutMs)
  }
  acceptance<T>(
    computerId: number,
    action: string,
    body: unknown,
    schema: z.ZodType<T>,
    requestId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    return this.call(computerId, action, body, schema, requestId, signal, timeoutMs)
  }
  async stream(
    computerId: number,
    action: string,
    body: unknown,
    requestId: string,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.transport.fetcherFor(computerId)(daemonUrl(action), {
        method: 'POST',
        redirect: 'error',
        signal: externalSignal
          ? AbortSignal.any([controller.signal, externalSignal])
          : controller.signal,
        headers: {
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
        throw invalidDaemonResponse(computerId, action, 'invalid JSON')
      }
      const parsed = errorResponse.safeParse(json)
      if (!parsed.success) throw invalidDaemonResponse(computerId, action, 'invalid error body')
      throw new DaemonClientError('DaemonRpcError', parsed.data.message, {
        status: response.status,
        ...parsed.data,
      })
    }
    this.recordSuccess(computerId)
    return response
  }
  /**
   * 大文件分片：原始字节 POST，超时必须 ≥ 客户端的 180 秒转发等待（默认 30 秒不够）。
   * query 里的 canonicalPath 会被 percent-encode，中文路径不会进 header。
   */
  async uploadChunk(
    computerId: number,
    input: { taskId: number; canonicalPath: string; offset: number },
    body: Uint8Array,
    requestId: string,
    externalSignal?: AbortSignal,
  ): Promise<{ receivedBytes: number }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 180_000)
    const query = new URLSearchParams({
      taskId: String(input.taskId),
      canonicalPath: input.canonicalPath,
      offset: String(input.offset),
    })
    let response: Response
    try {
      response = await this.transport.fetcherFor(computerId)(
        `${daemonUrl('workfile/upload/chunk')}?${query.toString()}`,
        {
          method: 'POST',
          redirect: 'error',
          signal: externalSignal
            ? AbortSignal.any([controller.signal, externalSignal])
            : controller.signal,
          headers: {
            'content-type': 'application/octet-stream',
            'x-request-id': requestId,
          },
          body,
        },
      )
    } catch (error) {
      if (controller.signal.aborted)
        throw new DaemonClientError('DaemonTimeout', 'Daemon request timed out')
      if (externalSignal?.aborted) throw error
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
      throw invalidDaemonResponse(computerId, 'workfile/upload/chunk', 'invalid JSON')
    }
    if (!response.ok) {
      const daemonError = errorResponse.safeParse(json)
      if (!daemonError.success)
        throw invalidDaemonResponse(computerId, 'workfile/upload/chunk', 'invalid error body')
      throw new DaemonClientError('DaemonRpcError', daemonError.data.message, {
        status: response.status,
        ...daemonError.data,
      })
    }
    const parsed = z.object({ receivedBytes: z.number().int().nonnegative() }).safeParse(json)
    if (!parsed.success)
      throw invalidDaemonResponse(computerId, 'workfile/upload/chunk', 'invalid success response')
    this.recordSuccess(computerId)
    return parsed.data
  }

  private async call<T>(
    computerId: number,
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
      response = await this.transport.fetcherFor(computerId)(daemonUrl(action), {
        method: 'POST',
        redirect: 'error',
        signal: externalSignal
          ? AbortSignal.any([controller.signal, externalSignal])
          : controller.signal,
        headers: {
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
      throw invalidDaemonResponse(computerId, action, 'invalid JSON')
    }
    if (!response.ok) {
      const daemonError = errorResponse.safeParse(json)
      if (daemonError.success)
        throw new DaemonClientError('DaemonRpcError', daemonError.data.message, {
          status: response.status,
          ...daemonError.data,
        })
      throw invalidDaemonResponse(computerId, action, 'invalid error body')
    }
    const p = schema.safeParse(json)
    if (!p.success) throw invalidDaemonResponse(computerId, action, 'invalid success response')
    if (recordEvidence) this.recordSuccess(computerId)
    return p.data
  }
}
