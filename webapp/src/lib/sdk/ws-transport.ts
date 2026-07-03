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
  reconnect?: { enabled?: boolean; baseDelayMs?: number; maxDelayMs?: number }
  heartbeat?: { intervalMs?: number; pongTimeoutMs?: number }
}

/** subscribe RPC 应答内容（subscribe-response.result）。 */
export interface SubscribeResult {
  firstAvailableSeq: number
  /** daemon 实际解析到的起始 seq（lastUUID 命中则为命中 seq，否则为 lastSeq） */
  effectiveLastSeq: number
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

const DEFAULT_BASE_DELAY_MS = 1000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_PONG_TIMEOUT_MS = 10_000

export class WsTransport {
  private ws: WebSocket | null = null
  private _status: ConnectionStatus = 'disconnected'
  private statusCallbacks = new Set<StatusCallback>()
  private eventCallbacks = new Set<EventCallback>()
  private taskEventCallbacks = new Set<TaskEventCallback>()
  private globalEventCallbacks = new Set<GlobalEventCallback>()
  private _connectReject: ((err: Error) => void) | null = null
  private connectPromise: Promise<void> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private readonly rpc: WsRpc
  private readonly reconnectCfg: { enabled: boolean; baseDelayMs: number; maxDelayMs: number }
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
      isConnected: () =>
        this._status === 'connected' && this.ws !== null && this.ws.readyState === WebSocket.OPEN,
      send: (frame) => {
        this.ws!.send(JSON.stringify(frame))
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
    if (this._status === 'connecting' && this.connectPromise) return this.connectPromise

    // 清理旧 WebSocket：防止旧回调干扰新连接
    if (this.ws) {
      const oldWs = this.ws
      this.ws = null
      oldWs.onopen = null
      oldWs.onclose = null
      oldWs.onerror = null
      oldWs.onmessage = null
      if (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING) {
        oldWs.close(1000, 'Replaced by new connection')
      }
      if (this._connectReject) {
        this._connectReject(new SdkError('Replaced by new connection', 0, 'NetworkError'))
        this._connectReject = null
        this.connectPromise = null
      }
    }

    this.setStatus('connecting')
    this.connectPromise = new Promise<void>((resolve, reject) => {
      this._connectReject = reject
      const ws = new WebSocket(this.url)
      this.ws = ws

      ws.onopen = () => {
        // stale 检查：旧 WebSocket 的 onopen 不应影响新连接
        if (this.ws !== ws) return
        if (this._status !== 'connecting') return
        this.setStatus('connected')
        this._connectReject = null
        this.connectPromise = null
        this.reconnectAttempt = 0
        this.logger.info('WS connected', { url: this.url })
        this.startHeartbeat()
        this.rpc.drainPendingCalls()
        resolve()
      }

      ws.onmessage = (ev: MessageEvent) => {
        this.handleMessage(ev.data as string)
      }

      ws.onerror = () => {
        // stale 检查：旧 WebSocket 的 onerror 不应影响新连接
        if (this.ws !== ws) return
        this.logger.debug('WS error', { url: this.url })
        // 不清除 connectPromise — 由 onclose 统一处理
      }

      ws.onclose = (ev: CloseEvent) => {
        // stale 检查：旧 WebSocket 的 onclose 不应影响新连接
        if (this.ws !== ws) return
        this.stopHeartbeat()
        this.logger.info('WS closed', { code: ev.code, reason: ev.reason })
        if (this._connectReject) {
          this._connectReject(new SdkError(`Failed to connect: ${this.url}`, 0, 'NetworkError'))
          this._connectReject = null
          this.connectPromise = null
          this.setStatus('disconnected')
          this.rpc.rejectAllInflight(new SdkError('WS closed during connect', 0, 'NetworkError'))
          return
        }
        // 已连过的连接断开：拒绝 inflight，等待重连
        this.rpc.rejectAllInflight(new SdkError('WS disconnected', 0, 'NetworkError'))
        if (this.reconnectCfg.enabled) {
          this.scheduleReconnect()
        } else {
          this.setStatus('disconnected')
        }
      }
    })

    return this.connectPromise
  }

  /** 重置重连退避状态（清除定时器 + 计数器归零）。前台恢复时调用。 */
  resetReconnect(): void {
    this.clearReconnect()
  }

  disconnect(): Promise<void> {
    this.logger.info('WS disconnecting')
    if (this._connectReject) {
      this._connectReject(new SdkError('Closed by client', 0, 'NetworkError'))
      this._connectReject = null
      this.connectPromise = null
    }
    this.setStatus('disconnected')
    this.clearReconnect()
    this.stopHeartbeat()
    this.rpc.rejectAllPending(new SdkError('Closed by client', 0, 'NetworkError'))
    this.rpc.rejectAllInflight(new SdkError('Closed by client', 0, 'NetworkError'))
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
    if (type === 'pong') {
      this.clearPongTimeout()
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
    const base = Math.min(
      this.reconnectCfg.baseDelayMs * 2 ** (this.reconnectAttempt - 1),
      this.reconnectCfg.maxDelayMs,
    )
    // 加 ±20% jitter 避免 thundering herd
    const delay = base * (0.8 + Math.random() * 0.4)
    this.logger.info('Scheduling reconnect', { attempt: this.reconnectAttempt, delayMs: delay })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect().catch((err: Error) => {
        this.logger.warn('Reconnect failed', { error: err.message })
        // 重连失败后继续调度下一次重连
        if (this.reconnectCfg.enabled) {
          this.scheduleReconnect()
        }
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
      // 启动 pong 超时计时器
      this.startPongTimeout()
    }, this.heartbeatMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.clearPongTimeout()
  }

  /**
   * 启动 pong 超时计时器。
   * 如果在 pongTimeoutMs 内没有收到 pong，主动关闭连接并触发重连。
   */
  private startPongTimeout(): void {
    this.clearPongTimeout()
    if (this.pongTimeoutMs <= 0) return

    this.pongTimeoutTimer = setTimeout(() => {
      this.pongTimeoutTimer = null
      if (this._status !== 'connected' || !this.ws) return

      this.logger.warn('Pong timeout, closing connection', {
        pongTimeoutMs: this.pongTimeoutMs,
      })

      // 主动关闭连接，触发 onclose → scheduleReconnect
      const ws = this.ws
      this.ws = null
      ws.onclose = null
      ws.onerror = null
      ws.onmessage = null
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1006, 'Pong timeout')
      }

      // 手动触发断连逻辑（因为 onclose 被置空了）
      this.stopHeartbeat()
      this.rpc.rejectAllInflight(new SdkError('Pong timeout', 0, 'NetworkError'))
      if (this.reconnectCfg.enabled) {
        this.scheduleReconnect()
      } else {
        this.setStatus('disconnected')
      }
    }, this.pongTimeoutMs)
  }

  /** 清除 pong 超时计时器。收到 pong 时调用。 */
  private clearPongTimeout(): void {
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
  }
}
