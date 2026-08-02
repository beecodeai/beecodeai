/**
 * WsTransport — WebSocket transport for daemon event streams (v4.3 三类事件模型)
 *
 * v4.3 协议帧：
 *  - global-event 帧（无需订阅）：broadcastToAll 推送给所有 WS 连接
 *    event 是 GlobalStreamEvent（task.created / session.created / session.updated）
 *  - task-event 帧（per-task 订阅）：subscribe-task 后才会收到
 *    event 是 TaskEvent（8 种业务事件）
 *  - session-event 帧（per-session 订阅）：subscribe 后才会收到
 *    event 是 StreamEvent（SDKMessage 或 SessionTerminated）
 *  - subscribe-task / unsubscribe-task RPC：v4.3 新增
 *
 * v4.2 RPC 化：
 *  - subscribe / unsubscribe 返回 Promise，内部委托 WsRpc 等待匹配的 *-response 帧
 *  - 客户端生成 requestId，daemon 原样回带，inflight Map 路由
 *  - 断连时拒绝所有 inflight 与 pending wsCall
 *  - ping/pong 仍为单帧心跳；event 帧仍走 onEvent 回调
 *
 * 职责划分：
 *  - WsTransport（本文件）：WebSocket 生命周期（connect/disconnect/reconnect/heartbeat）
 *    + 消息分发（event / *-response / pong）
 *  - WsRpc（ws-rpc.ts）：requestId 生成、inflight Map、pendingCalls、超时
 */

import type { AgentState } from '@/utils/agent-state'
import type { ConnectionStatus, GlobalStreamEvent, StreamEvent } from '../schemas/index.js'
import { SdkError } from './errors.js'
import type { Logger } from './logger.js'
import type { WsCallOptions } from './ws-rpc.js'
import { WsRpc } from './ws-rpc.js'

export interface WsTransportConfig {
  url: string
  logger: Logger
  connectTimeoutMs?: number
  reconnect?: { enabled?: boolean; baseDelayMs?: number; maxDelayMs?: number }
  heartbeat?: { intervalMs?: number; pongTimeoutMs?: number }
}

/** subscribe RPC 应答内容（subscribe-response.result）。 */
export interface SubscribeResult {
  status: AgentState
}

/** subscribe-task RPC 应答内容（subscribe-task-response.result）。 */
export interface SubscribeTaskResult {
  firstAvailableEventId: number
}

export type { WsCallOptions } from './ws-rpc.js'

type StatusCallback = (status: ConnectionStatus) => void
type EventCallback = (event: StreamEvent) => void
type TaskEventCallback = (event: Record<string, unknown>) => void
type GlobalEventCallback = (event: GlobalStreamEvent) => void
export type ReconnectReason = 'foreground' | 'online'
type ConnectionOrigin = 'initial' | 'retry' | ReconnectReason

class ConnectionSupersededError extends Error {
  replacement: Promise<void> | null = null

  constructor() {
    super('Connection attempt superseded')
    this.name = 'ConnectionSupersededError'
  }
}

interface ConnectionGeneration {
  id: number
  origin: ConnectionOrigin
  phase: 'connecting' | 'connected'
  ws: WebSocket
  startedAt: number
  connectTimer: ReturnType<typeof setTimeout> | null
  promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
  settled: boolean
}

interface TerminateOptions {
  retry: boolean
  rejectPending?: boolean
  closeCode?: number
  closeReason?: string
  closeSocket?: boolean
}

const DEFAULT_BASE_DELAY_MS = 1000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_PONG_TIMEOUT_MS = 10_000

export class WsTransport {
  private _status: ConnectionStatus = 'disconnected'
  private statusCallbacks = new Set<StatusCallback>()
  private eventCallbacks = new Set<EventCallback>()
  private taskEventCallbacks = new Set<TaskEventCallback>()
  private globalEventCallbacks = new Set<GlobalEventCallback>()
  private activeGeneration: ConnectionGeneration | null = null
  private nextGenerationId = 0
  private hasConnectedOnce = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimerToken = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private readonly rpc: WsRpc
  private readonly reconnectCfg: { enabled: boolean; baseDelayMs: number; maxDelayMs: number }
  private readonly connectTimeoutMs: number
  private readonly heartbeatMs: number
  private readonly pongTimeoutMs: number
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
    this.connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.heartbeatMs = config.heartbeat?.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.pongTimeoutMs = config.heartbeat?.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS

    // pong 超时必须小于心跳间隔，否则 pong 超时永远不会触发
    if (this.pongTimeoutMs > 0 && this.pongTimeoutMs >= this.heartbeatMs) {
      this.logger.warn('pongTimeoutMs should be less than heartbeat interval', {
        pongTimeoutMs: this.pongTimeoutMs,
        heartbeatMs: this.heartbeatMs,
      })
    }

    this.rpc = new WsRpc({
      logger: this.logger,
      isConnected: () => {
        const generation = this.activeGeneration
        return (
          this._status === 'connected' &&
          generation?.phase === 'connected' &&
          generation.ws.readyState === WebSocket.OPEN
        )
      },
      send: (frame) => {
        this.activeGeneration!.ws.send(JSON.stringify(frame))
      },
    })
  }

  get status(): ConnectionStatus {
    return this._status
  }

  onStatus(cb: StatusCallback): () => void {
    this.statusCallbacks.add(cb)
    return () => {
      this.statusCallbacks.delete(cb)
    }
  }

  onEvent(cb: EventCallback): () => void {
    this.eventCallbacks.add(cb)
    return () => {
      this.eventCallbacks.delete(cb)
    }
  }

  onTaskEvent(cb: TaskEventCallback): () => void {
    this.taskEventCallbacks.add(cb)
    return () => {
      this.taskEventCallbacks.delete(cb)
    }
  }

  onGlobalEvent(cb: GlobalEventCallback): () => void {
    this.globalEventCallbacks.add(cb)
    return () => {
      this.globalEventCallbacks.delete(cb)
    }
  }

  private setStatus(s: ConnectionStatus): void {
    if (this._status === s) return
    this._status = s
    for (const cb of this.statusCallbacks) cb(s)
  }

  connect(): Promise<void> {
    if (this._status === 'connected') return Promise.resolve()
    if (this.activeGeneration?.phase === 'connecting') {
      return this.followSuperseded(this.activeGeneration.promise)
    }
    this.clearReconnect()
    const origin: ConnectionOrigin = this.hasConnectedOnce ? 'retry' : 'initial'
    return this.followSuperseded(this.startGenerationSafely(origin))
  }

  reconnectNow(reason: ReconnectReason): Promise<void> {
    const current = this.activeGeneration
    if (current?.phase === 'connecting') {
      const sameReason = current.origin === reason
      const onlineAlreadyConnecting = current.origin === 'online' && reason === 'foreground'
      if (sameReason || onlineAlreadyConnecting) {
        return this.followSuperseded(current.promise)
      }
    }
    this.clearReconnect()
    let supersededError: ConnectionSupersededError | null = null
    if (current) {
      supersededError = new ConnectionSupersededError()
      this.terminateGeneration(current.id, supersededError, {
        retry: false,
        closeCode: 4001,
        closeReason: 'Connection superseded',
      })
    }
    const replacement = this.startGenerationSafely(reason)
    if (supersededError) supersededError.replacement = replacement
    return this.followSuperseded(replacement)
  }

  disconnect(): Promise<void> {
    this.logger.info('WS disconnecting')
    this.clearReconnect()
    const error = new SdkError('Closed by client', 0, 'NetworkError')
    if (this.activeGeneration) {
      this.terminateGeneration(this.activeGeneration.id, error, {
        retry: false,
        rejectPending: true,
        closeCode: 1000,
        closeReason: 'Client disconnect',
      })
    } else {
      this.stopHeartbeat()
      this.rpc.rejectAllPending(error)
      this.rpc.rejectAllInflight(error)
      this.setStatus('disconnected')
    }
    return Promise.resolve()
  }

  private startGeneration(origin: ConnectionOrigin): ConnectionGeneration {
    const id = ++this.nextGenerationId
    const ws = new WebSocket(this.url)
    let resolvePromise!: () => void
    let rejectPromise!: (error: Error) => void
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const generation: ConnectionGeneration = {
      id,
      origin,
      phase: 'connecting',
      ws,
      startedAt: Date.now(),
      connectTimer: null,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      settled: false,
    }
    this.activeGeneration = generation
    this.setStatus(origin === 'initial' ? 'connecting' : 'reconnecting')
    this.logger.info('WS attempt started', { attemptId: id, origin, url: this.url })

    generation.connectTimer = setTimeout(() => {
      if (!this.isActiveGeneration(id)) return
      const error = new SdkError(
        `WS connect timed out after ${this.connectTimeoutMs}ms`,
        0,
        'Timeout',
      )
      this.logger.warn('WS attempt timed out', {
        attemptId: id,
        origin,
        timeoutMs: this.connectTimeoutMs,
      })
      this.terminateGeneration(id, error, {
        retry: true,
        closeCode: 4000,
        closeReason: 'Connect timeout',
      })
    }, this.connectTimeoutMs)

    ws.onopen = () => {
      if (
        !this.isActiveGeneration(id) ||
        generation.phase !== 'connecting' ||
        ws.readyState !== WebSocket.OPEN
      ) {
        return
      }
      this.clearGenerationConnectTimer(generation)
      generation.phase = 'connected'
      generation.settled = true
      this.hasConnectedOnce = true
      this.reconnectAttempt = 0
      this.setStatus('connected')
      this.logger.info('WS attempt connected', {
        attemptId: id,
        origin,
        durationMs: Date.now() - generation.startedAt,
        url: this.url,
      })
      this.startHeartbeat(id)
      this.rpc.drainPendingCalls()
      generation.resolve()
    }

    ws.onmessage = (ev: MessageEvent) => {
      if (!this.isActiveGeneration(id)) return
      this.handleMessage(ev.data as string, id)
    }

    ws.onerror = () => {
      if (!this.isActiveGeneration(id)) return
      this.logger.debug('WS error', { attemptId: id, origin, url: this.url })
    }

    ws.onclose = (ev: CloseEvent) => {
      if (!this.isActiveGeneration(id)) return
      const error = new SdkError(
        generation.phase === 'connecting' ? `Failed to connect: ${this.url}` : 'WS disconnected',
        0,
        'NetworkError',
      )
      this.logger.info('WS closed', {
        attemptId: id,
        origin,
        code: ev.code,
        reason: ev.reason,
      })
      this.terminateGeneration(id, error, { retry: true, closeSocket: false })
    }

    return generation
  }

  private startGenerationSafely(origin: ConnectionOrigin): Promise<void> {
    try {
      return this.startGeneration(origin).promise
    } catch (cause) {
      const error = new SdkError(
        `Failed to create WebSocket: ${cause instanceof Error ? cause.message : String(cause)}`,
        0,
        'NetworkError',
      )
      this.logger.warn('WS attempt creation failed', { origin, error: error.message })
      if (this.reconnectCfg.enabled) {
        this.scheduleReconnect()
      } else {
        this.setStatus('disconnected')
      }
      return Promise.reject(error)
    }
  }

  private followSuperseded(promise: Promise<void>): Promise<void> {
    return promise.catch((error: unknown) => {
      if (!(error instanceof ConnectionSupersededError)) throw error
      if (error.replacement) return this.followSuperseded(error.replacement)
      if (this._status === 'connected') return
      const current = this.activeGeneration
      if (!current) throw error
      return this.followSuperseded(current.promise)
    })
  }

  private terminateGeneration(generationId: number, error: Error, options: TerminateOptions): void {
    const generation = this.activeGeneration
    if (!generation || generation.id !== generationId) return

    this.clearGenerationConnectTimer(generation)
    this.stopHeartbeat(generationId)
    this.activeGeneration = null
    generation.ws.onopen = null
    generation.ws.onclose = null
    generation.ws.onerror = null
    generation.ws.onmessage = null

    try {
      if (
        options.closeSocket !== false &&
        (generation.ws.readyState === WebSocket.OPEN ||
          generation.ws.readyState === WebSocket.CONNECTING)
      ) {
        generation.ws.close(options.closeCode, options.closeReason)
      }
    } catch (closeError) {
      this.logger.warn('WS close failed', {
        attemptId: generationId,
        error: closeError instanceof Error ? closeError.message : String(closeError),
      })
    } finally {
      if (!generation.settled) {
        generation.settled = true
        generation.reject(error)
      }
      this.rpc.rejectAllInflight(error)
      if (options.rejectPending) this.rpc.rejectAllPending(error)

      this.logger.info('WS generation terminated', {
        attemptId: generationId,
        origin: generation.origin,
        reason: error.message,
        retry: options.retry && this.reconnectCfg.enabled,
      })

      if (options.retry && this.reconnectCfg.enabled) {
        this.scheduleReconnect()
      } else if (!(error instanceof ConnectionSupersededError)) {
        this.setStatus('disconnected')
      }
    }
  }

  private isActiveGeneration(id: number): boolean {
    return this.activeGeneration?.id === id
  }

  private clearGenerationConnectTimer(generation: ConnectionGeneration): void {
    if (generation.connectTimer) {
      clearTimeout(generation.connectTimer)
      generation.connectTimer = null
    }
  }

  // ─── RPC 调用 ──────────────────────────────────────────────────────

  /**
   * 订阅 session 的 SDK 消息流（WS subscribe RPC）。
   *
   * 新协议（session store）：传 `lastSeq` 增量起点（默认 0），daemon 从 store replay
   * `seq > lastSeq` 的 normalized 行。旧协议用 `lastUUID` 已由 webapp 侧移除。
   */
  subscribe(sessionId: string, lastSeq?: number, opts?: WsCallOptions): Promise<SubscribeResult> {
    const payload: Record<string, unknown> = { sessionId }
    if (lastSeq !== undefined) payload.lastSeq = lastSeq
    return this.rpc.wsCall<SubscribeResult>('subscribe', payload, opts)
  }

  unsubscribe(sessionId: string, opts?: WsCallOptions): Promise<void> {
    return this.rpc.wsCall<void>('unsubscribe', { sessionId }, opts)
  }

  /**
   * 订阅指定 task 的 TaskEvent 流（v4.3 per-task 推送）。
   *
   * daemon 重放 id > lastEventId 的事件，并在收到新事件时推送 task-event 帧。
   * 返回 firstAvailableEventId 用于客户端感知服务端历史起点。
   */
  subscribeTask(
    taskId: string,
    lastEventId?: number,
    opts?: WsCallOptions,
  ): Promise<SubscribeTaskResult> {
    const payload: Record<string, unknown> = { taskId }
    if (lastEventId !== undefined) payload.lastEventId = lastEventId
    return this.rpc.wsCall<SubscribeTaskResult>('subscribe-task', payload, opts)
  }

  /** 取消订阅 task 的事件流（v4.3 协议能力，daemon 未来实现 task.deleted 后接线）。 */
  unsubscribeTask(taskId: string, opts?: WsCallOptions): Promise<void> {
    return this.rpc.wsCall<void>('unsubscribe-task', { taskId }, opts)
  }

  /** 低层 RPC 调用（subscribe / unsubscribe 之外的扩展用）。 */
  wsCall<T>(type: string, payload: Record<string, unknown>, opts?: WsCallOptions): Promise<T> {
    return this.rpc.wsCall<T>(type, payload, opts)
  }

  // ─── 消息分发 ──────────────────────────────────────────────────────

  private handleMessage(raw: string, generationId: number): void {
    this.logger.trace('WS recv', { len: raw.length })
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(raw)
    } catch {
      this.logger.warn('Failed to parse WS message', { raw: raw.slice(0, 200) })
      return
    }
    const type = msg.type as string
    if (type === 'pong') {
      this.clearPongTimeout(generationId)
      return
    }
    if (type === 'global-event') {
      this.dispatchGlobalEvent(msg)
      return
    }
    if (type === 'session-event') {
      this.dispatchEvent(msg)
      return
    }
    if (type === 'task-event') {
      this.dispatchTaskEvent(msg)
      return
    }
    if (typeof type === 'string' && type.endsWith('-response')) {
      this.rpc.dispatchResponse(msg)
      return
    }
    this.logger.debug('Unknown WS message type', { type })
  }

  private dispatchGlobalEvent(msg: Record<string, unknown>): void {
    const event = msg.event as GlobalStreamEvent
    this.logger.debug('Global event received', { eventType: event?.type })
    for (const cb of this.globalEventCallbacks) {
      try {
        cb(event)
      } catch (err) {
        this.logger.error('Global event callback error', { error: err })
      }
    }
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

  private dispatchTaskEvent(msg: Record<string, unknown>): void {
    const event = msg.event as Record<string, unknown>
    this.logger.debug('Task event received', { eventType: event?.type })
    for (const cb of this.taskEventCallbacks) {
      try {
        cb(event)
      } catch (err) {
        this.logger.error('Task event callback error', { error: err })
      }
    }
  }

  // ─── 重连 / 心跳 ───────────────────────────────────────────────────

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return
    this.setStatus('reconnecting')
    this.reconnectAttempt++
    const token = ++this.reconnectTimerToken
    const base = Math.min(
      this.reconnectCfg.baseDelayMs * 2 ** (this.reconnectAttempt - 1),
      this.reconnectCfg.maxDelayMs,
    )
    // 加 ±20% jitter 避免 thundering herd
    const delay = base * (0.8 + Math.random() * 0.4)
    this.logger.info('Scheduling reconnect', {
      attempt: this.reconnectAttempt,
      delayMs: delay,
      token,
    })
    this.reconnectTimer = setTimeout(() => {
      if (token !== this.reconnectTimerToken) return
      this.reconnectTimer = null
      this.followSuperseded(this.startGenerationSafely('retry')).catch((err: Error) => {
        this.logger.warn('Reconnect failed', { error: err.message })
      })
    }, delay)
  }

  private clearReconnect(): void {
    this.reconnectTimerToken++
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempt = 0
  }

  private startHeartbeat(generationId: number): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      const generation = this.activeGeneration
      if (
        generation?.id !== generationId ||
        generation.phase !== 'connected' ||
        generation.ws.readyState !== WebSocket.OPEN
      ) {
        return
      }
      try {
        generation.ws.send(JSON.stringify({ type: 'ping' }))
        this.startPongTimeout(generationId)
      } catch (error) {
        this.terminateGeneration(
          generationId,
          error instanceof Error ? error : new SdkError(String(error), 0, 'NetworkError'),
          { retry: true, closeCode: 4002, closeReason: 'Heartbeat send failed' },
        )
      }
    }, this.heartbeatMs)
  }

  private stopHeartbeat(generationId?: number): void {
    if (generationId !== undefined && !this.isActiveGeneration(generationId)) return
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.clearPongTimeout(generationId)
  }

  /**
   * 启动 pong 超时计时器。
   * 如果在 pongTimeoutMs 内没有收到 pong，主动关闭连接并触发重连。
   */
  private startPongTimeout(generationId: number): void {
    this.clearPongTimeout()
    if (this.pongTimeoutMs <= 0) return

    this.pongTimeoutTimer = setTimeout(() => {
      this.pongTimeoutTimer = null
      const generation = this.activeGeneration
      if (generation?.id !== generationId || generation.phase !== 'connected') return

      this.logger.warn('Pong timeout, closing connection', {
        attemptId: generationId,
        pongTimeoutMs: this.pongTimeoutMs,
      })
      this.terminateGeneration(generationId, new SdkError('Pong timeout', 0, 'NetworkError'), {
        retry: true,
        closeCode: 4002,
        closeReason: 'Pong timeout',
      })
    }, this.pongTimeoutMs)
  }

  /** 清除 pong 超时计时器。收到 pong 时调用。 */
  private clearPongTimeout(generationId?: number): void {
    if (generationId !== undefined && !this.isActiveGeneration(generationId)) return
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
  }
}
