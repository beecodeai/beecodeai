/**
 * WsRpc — WebSocket RPC 调用层（wire protocol v4.2）
 *
 * 职责单一：管理 requestId 生成、inflight Map、pendingCalls 队列，
 * 将 `wsCall` 发出的请求与 `*-response` 帧按 requestId 配对。
 *
 * 不持有 WebSocket 本身：通过注入的 `send` / `isConnected` 与传输层解耦，
 * 由 WsTransport 在连接生命周期的关键时点调用 drain / rejectAll。
 */

import { SdkError } from './errors.js'
import type { Logger } from './logger.js'

export interface WsCallOptions {
  timeoutMs?: number
}

/** WsRpc 与传输层的依赖注入边界。 */
export interface WsRpcDeps {
  logger: Logger
  /** 是否已连接；未连接时 wsCall 入 pendingCalls。 */
  isConnected: () => boolean
  /** 发送一帧（已序列化前的对象）。仅在 isConnected() 为 true 时被调用。 */
  send: (frame: Record<string, unknown>) => void
}

interface InflightCall {
  requestId: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

interface PendingCall {
  type: string
  payload: Record<string, unknown>
  requestId: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timeoutMs: number | undefined
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000

export class WsRpc {
  private inflight = new Map<string, InflightCall>()
  private pendingCalls: PendingCall[] = []
  private requestIdCounter = 0
  private readonly logger: Logger
  private readonly isConnected: () => boolean
  private readonly send: (frame: Record<string, unknown>) => void

  constructor(deps: WsRpcDeps) {
    this.logger = deps.logger
    this.isConnected = deps.isConnected
    this.send = deps.send
  }

  /**
   * RPC 调用：发送 `{type, requestId, ...payload}`，等待
   * `{type:type+'-response', requestId, ok, result?|error?}` 应答。
   * - 未连接时排队，连接建立后由 drainPendingCalls flush
   * - 超时拒绝并从 inflight 删除
   * - 断连时由 rejectAllInflight / rejectAllPending 统一拒绝
   */
  wsCall<T>(type: string, payload: Record<string, unknown>, opts?: WsCallOptions): Promise<T> {
    const requestId = this.nextRequestId()
    return new Promise<T>((resolve, reject) => {
      const resolveAsUnknown = resolve as (v: unknown) => void
      if (!this.isConnected()) {
        this.pendingCalls.push({
          type,
          payload,
          requestId,
          resolve: resolveAsUnknown,
          reject,
          timeoutMs: opts?.timeoutMs,
        })
        return
      }
      this.sendCall(type, payload, requestId, resolveAsUnknown, reject, opts?.timeoutMs)
    })
  }

  /** 路由一个 `*-response` 帧到对应 inflight 调用。 */
  dispatchResponse(msg: Record<string, unknown>): void {
    const requestId = msg.requestId as string | undefined
    if (!requestId) {
      this.logger.debug('Response missing requestId', { type: msg.type })
      return
    }
    const call = this.inflight.get(requestId)
    if (!call) {
      this.logger.debug('Response with unknown requestId', { requestId, type: msg.type })
      return
    }
    this.inflight.delete(requestId)
    if (call.timer) clearTimeout(call.timer)

    if (msg.ok === true) {
      // unsubscribe-response 没有 result 字段，按 undefined 处理
      call.resolve((msg as { result?: unknown }).result)
    } else {
      const err = (msg as { error?: { code?: string; message?: string } }).error
      const code = err?.code ?? 'UnknownError'
      const message = err?.message ?? '未知错误'
      call.reject(new SdkError(message, 0, code))
    }
  }

  /** 连接建立后 flush 所有排队的调用。 */
  drainPendingCalls(): void {
    const pending = this.pendingCalls
    this.pendingCalls = []
    for (const c of pending) {
      this.sendCall(c.type, c.payload, c.requestId, c.resolve, c.reject, c.timeoutMs)
    }
  }

  /** 断连时拒绝所有 inflight 调用。 */
  rejectAllInflight(err: Error): void {
    if (this.inflight.size === 0) return
    const calls = Array.from(this.inflight.values())
    this.inflight.clear()
    for (const c of calls) {
      if (c.timer) clearTimeout(c.timer)
      c.reject(err)
    }
  }

  /** 关闭时拒绝所有尚未发出的 pending 调用。 */
  rejectAllPending(err: Error): void {
    const pending = this.pendingCalls
    this.pendingCalls = []
    for (const c of pending) c.reject(err)
  }

  private sendCall(
    type: string,
    payload: Record<string, unknown>,
    requestId: string,
    resolve: (v: unknown) => void,
    reject: (err: Error) => void,
    timeoutMs: number | undefined,
  ): void {
    const effectiveTimeout = timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    const timer: ReturnType<typeof setTimeout> | null =
      effectiveTimeout > 0
        ? setTimeout(() => {
            const call = this.inflight.get(requestId)
            if (!call) return
            this.inflight.delete(requestId)
            this.logger.warn('ws call timeout', { type, timeoutMs: effectiveTimeout })
            reject(new SdkError('请求超时，请稍后重试', 0, 'Timeout'))
          }, effectiveTimeout)
        : null
    this.inflight.set(requestId, { requestId, resolve, reject, timer })

    try {
      this.send({ type, requestId, ...payload })
    } catch (err) {
      this.inflight.delete(requestId)
      if (timer) clearTimeout(timer)
      if (err instanceof SdkError) {
        reject(err)
      } else {
        this.logger.warn('ws call send failed', { type, error: err })
        reject(new SdkError('网络连接失败，请检查网络后重试', 0, 'NetworkError'))
      }
    }
  }

  private nextRequestId(): string {
    this.requestIdCounter += 1
    return `c-${Date.now().toString(36)}-${this.requestIdCounter}`
  }
}
