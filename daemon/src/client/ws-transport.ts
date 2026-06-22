/**
 * WsTransport — WebSocket transport for daemon event streams (v4.2)
 *
 * v4.2 RPC 化：
 *  - subscribe / unsubscribe 返回 Promise，内部通过 wsCall 等待匹配的 *-response 帧
 *  - 客户端生成 requestId，daemon 原样回带，inflight Map 路由
 *  - 断连时拒绝所有 inflight 与 pending wsCall
 *  - ping/pong 仍为单帧心跳；event 帧仍走 onEvent 回调
 *
 * v4.1 与此实现差异：
 *  - 删除 onSubscribed 回调（subscribe Promise 自身已带 firstAvailableSeq/status）
 *  - 删除 pendingSubscribes 队列（统一进 pendingCalls）
 */

import type { ConnectionStatus, StreamEvent } from '../schemas/index'
import { SdkTransportError } from './errors'
import type { Logger } from './logger'

export interface WsTransportConfig {
  url: string
  logger: Logger
  reconnect?: { enabled?: boolean; baseDelayMs?: number; maxDelayMs?: number }
  heartbeat?: { intervalMs?: number }
}

type StatusCallback = (status: ConnectionStatus) => void
type EventCallback = (event: StreamEvent) => void

export interface SubscribeResult {
  firstAvailableSeq: number
  status: 'preparing' | 'opening' | 'idle' | 'turn-running' | 'closing'
}

interface WsCallOptions {
  timeoutMs?: number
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

const DEFAULT_BASE_DELAY_MS = 1000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_CALL_TIMEOUT_MS = 30_000

export class WsTransport {
  private ws: WebSocket | null = null
  private _status: ConnectionStatus = 'disconnected'
  private statusCallbacks = new Set<StatusCallback>()
  private eventCallbacks = new Set<EventCallback>()
  private _connectReject: ((err: Error) => void) | null = null
  private connectPromise: Promise<void> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectAttempt = 0
  private inflight = new Map<string, InflightCall>()
  private pendingCalls: PendingCall[] = []
  private requestIdCounter = 0
  private readonly reconnectCfg: { enabled: boolean; baseDelayMs: number; maxDelayMs: number }
  private readonly heartbeatMs: number
  private readonly url: string
  private readonly logger: Logger

  constructor(config: WsTransportConfig) {
    this.url = config.url
    this.logger = config.logger
    this.reconnectCfg = {
      enabled: config.reconnect?.enabled ?? true,
      baseDelayMs: config.reconnect?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
      maxDelayMs: config.reconnect?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    }
    this.heartbeatMs = config.heartbeat?.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  }

  get status(): ConnectionStatus {
    return this._status
  }

  onStatus(cb: StatusCallback): () => void {
    return this.trackCb(this.statusCallbacks, cb)
  }
  onEvent(cb: EventCallback): () => void {
    return this.trackCb(this.eventCallbacks, cb)
  }

  private trackCb<T>(set: Set<T>, cb: T): () => void {
    set.add(cb)
    return () => {
      set.delete(cb)
    }
  }

  private setStatus(s: ConnectionStatus): void {
    if (this._status === s) return
    this._status = s
    for (const cb of this.statusCallbacks) cb(s)
  }

  connect(): Promise<void> {
    if (this._status === 'connected') return Promise.resolve()
    if (this._status === 'connecting' && this.connectPromise) return this.connectPromise

    this.setStatus('connecting')
    this.connectPromise = new Promise<void>((resolve, reject) => {
      this._connectReject = reject
      const ws = new WebSocket(this.url)
      this.ws = ws

      ws.onopen = () => {
        if (this._status !== 'connecting') return
        this.setStatus('connected')
        this._connectReject = null
        this.reconnectAttempt = 0
        this.logger.info('WS connected', { url: this.url })
        this.startHeartbeat()
        this.drainPendingCalls()
        resolve()
      }

      ws.onmessage = (ev: MessageEvent) => {
        this.handleMessage(ev.data as string)
      }

      ws.onerror = () => {
        this.logger.debug('WS error', { url: this.url })
        if (this.connectPromise) {
          const rej = this._connectReject
          this._connectReject = null
          this.connectPromise = null
          rej?.(new SdkTransportError(`WS error: ${this.url}`))
        }
      }

      ws.onclose = (ev: CloseEvent) => {
        this.stopHeartbeat()
        this.logger.info('WS closed', { code: ev.code, reason: ev.reason })
        if (this._connectReject) {
          this._connectReject(new SdkTransportError(`Failed to connect: ${this.url}`))
          this._connectReject = null
          this.connectPromise = null
          this.setStatus('disconnected')
          this.rejectAllInflight(new SdkTransportError('WS closed during connect'))
          return
        }
        // 已连过的连接断开：拒绝 inflight，等待重连
        this.rejectAllInflight(new SdkTransportError('WS disconnected'))
        if (this.reconnectCfg.enabled) {
          this.scheduleReconnect()
        } else {
          this.setStatus('disconnected')
        }
      }
    })

    const p = this.connectPromise
    this.connectPromise = null
    return p
  }

  disconnect(): Promise<void> {
    this.logger.info('WS disconnecting')
    if (this._connectReject) {
      this._connectReject(new SdkTransportError('Closed by client'))
      this._connectReject = null
      this.connectPromise = null
    }
    this.setStatus('disconnected')
    this.clearReconnect()
    this.stopHeartbeat()
    this.rejectAllPending(new SdkTransportError('Closed by client'))
    this.rejectAllInflight(new SdkTransportError('Closed by client'))
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.onclose = null
        ws.close(1000, 'Client disconnect')
      }
    }
    return Promise.resolve()
  }

  // ─── RPC 调用 ──────────────────────────────────────────────────────

  subscribe(
    sessionId: string,
    lastSeq?: number,
    lastUUID?: string,
    opts?: WsCallOptions,
  ): Promise<SubscribeResult> {
    const payload: Record<string, unknown> = { sessionId }
    if (lastSeq !== undefined) payload.lastSeq = lastSeq
    if (lastUUID !== undefined) payload.lastUUID = lastUUID
    return this.wsCall<SubscribeResult>('subscribe', payload, opts)
  }

  unsubscribe(sessionId: string, opts?: WsCallOptions): Promise<void> {
    return this.wsCall<void>('unsubscribe', { sessionId }, opts)
  }

  /**
   * RPC 调用：发送 `{type, requestId, ...payload}`，等待 `{type:type+'-response', requestId, ok, result?|error?}` 应答。
   * - 未连接时排队，连接建立后自动 flush
   * - 超时拒绝
   * - 断连时拒绝所有 inflight 与 pending
   */
  wsCall<T>(type: string, payload: Record<string, unknown>, opts?: WsCallOptions): Promise<T> {
    const requestId = this.nextRequestId()
    return new Promise<T>((resolve, reject) => {
      const resolveAsUnknown = resolve as (v: unknown) => void
      if (this._status !== 'connected' || !this.ws) {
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
            reject(new SdkTransportError(`wsCall(${type}) timed out after ${effectiveTimeout}ms`))
          }, effectiveTimeout)
        : null
    this.inflight.set(requestId, { requestId, resolve, reject, timer })

    const frame = { type, requestId, ...payload }
    try {
      this.ws!.send(JSON.stringify(frame))
    } catch (err) {
      this.inflight.delete(requestId)
      if (timer) clearTimeout(timer)
      reject(err instanceof Error ? err : new SdkTransportError(String(err)))
    }
  }

  private nextRequestId(): string {
    this.requestIdCounter += 1
    return `c-${Date.now().toString(36)}-${this.requestIdCounter}`
  }

  // ─── 消息分发 ──────────────────────────────────────────────────────

  private handleMessage(raw: string): void {
    this.logger.trace('WS recv', { len: raw.length })
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(raw)
    } catch {
      this.logger.warn('Failed to parse WS message', { raw: raw.slice(0, 200) })
      return
    }
    const type = msg.type as string
    if (type === 'pong') return
    if (type === 'event') {
      this.dispatchEvent(msg)
      return
    }
    if (typeof type === 'string' && type.endsWith('-response')) {
      this.dispatchResponse(msg)
      return
    }
    this.logger.debug('Unknown WS message type', { type })
  }

  private dispatchEvent(msg: Record<string, unknown>): void {
    const event = msg.event as StreamEvent
    for (const cb of this.eventCallbacks) {
      try {
        cb(event)
      } catch (err) {
        this.logger.error('Event callback error', { error: err })
      }
    }
  }

  private dispatchResponse(msg: Record<string, unknown>): void {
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
      const message = err?.message ?? 'Unknown error'
      call.reject(new SdkTransportError(`${code}: ${message}`))
    }
  }

  private drainPendingCalls(): void {
    const pending = this.pendingCalls
    this.pendingCalls = []
    for (const c of pending) {
      this.sendCall(c.type, c.payload, c.requestId, c.resolve, c.reject, c.timeoutMs)
    }
  }

  private rejectAllInflight(err: Error): void {
    if (this.inflight.size === 0) return
    const calls = Array.from(this.inflight.values())
    this.inflight.clear()
    for (const c of calls) {
      if (c.timer) clearTimeout(c.timer)
      c.reject(err)
    }
  }

  private rejectAllPending(err: Error): void {
    const pending = this.pendingCalls
    this.pendingCalls = []
    for (const c of pending) c.reject(err)
  }

  // ─── 重连 / 心跳 ───────────────────────────────────────────────────

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return
    this.setStatus('reconnecting')
    this.reconnectAttempt++
    const delay = Math.min(
      this.reconnectCfg.baseDelayMs * 2 ** (this.reconnectAttempt - 1),
      this.reconnectCfg.maxDelayMs,
    )
    this.logger.info('Scheduling reconnect', { attempt: this.reconnectAttempt, delayMs: delay })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect().catch((err: Error) => {
        this.logger.warn('Reconnect failed', { error: err.message })
      })
    }, delay)
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempt = 0
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => {
      if (this._status !== 'connected' || !this.ws) return
      this.ws.send(JSON.stringify({ type: 'ping' }))
    }, this.heartbeatMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }
}
