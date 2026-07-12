/**
 * SdkQuery — daemon-sdk 的 Session 客户端（v4.2 session-scoped）
 *
 * 管理事件流和回调处理。通过 HttpWireClient 接收 StreamEvent，
 * 通过 AsyncGenerator 暴露给消费者。支持延迟初始化。
 *
 * v4.2 行为：
 *  - receiveEvents 是 session-scoped：多个 turn 共享一个 consume loop，仅在
 *    SessionTerminated 帧（dead 或 closed）或本地 close() 后终止。
 *  - subscribe 用 lastSeq 定位增量（daemon store replay 或 buffer hit）。
 *  - 重连 subscribe 失败（如 SessionNotFound）→ 合成 SessionTerminated{dead}
 *    入队，consumer loop 自然终止。
 */

import type { SDKUserMessage, StreamEvent } from '../schemas/index'
import type { HttpWireClient } from './wire-client'

type InitResult = { sessionId: string }

export class SdkQuery {
  private sessionId = ''
  private readonly wireClient: HttpWireClient
  private eventQueue: StreamEvent[] = []
  private lastReceivedSeq = -1
  /** close() 调用后置 true；永久终止所有 receiveEvents（与 SessionTerminated 区分） */
  private closed = false
  private initResolve: ((value: InitResult) => void) | null = null
  private initReject: ((reason: Error) => void) | null = null
  private initPromise = new Promise<InitResult>((resolve, reject) => {
    this.initResolve = resolve
    this.initReject = reject
  })
  private initialized = false
  private waiter: (() => void) | null = null
  private cleanupEvent: (() => void) | null = null
  private cleanupStatus: (() => void) | null = null
  /** 标记首次 subscribe 是否已经成功兑现 — 用于区分首次 subscribe 与重连 subscribe */
  private firstSubscribeDone = false

  constructor(wireClient: HttpWireClient) {
    this.wireClient = wireClient
  }

  /** 延迟初始化：设置 sessionId，注册监听器，订阅 WS */
  init(sessionId: string): void {
    if (this.initialized) return
    this.initialized = true
    this.sessionId = sessionId

    this.cleanupEvent = this.wireClient.onEvent((event) => {
      if (event.sessionId !== this.sessionId || event.seq <= this.lastReceivedSeq) return
      this.lastReceivedSeq = event.seq
      this.eventQueue.push(event)
      this.wakeUp()
    })

    // 重连恢复：onStatus 收到 connected → 重订阅；
    // 若 subscribe 拒绝（如 SessionNotFound），合成 SessionTerminated{dead}。
    this.cleanupStatus = this.wireClient.onStatus((status) => {
      if (status === 'connected' && this.initialized && !this.closed) {
        void this.doSubscribe()
      }
    })

    // 首次订阅：连接已建立则立即订阅；否则等首个 connected 回调来订阅。
    if (this.wireClient.getStatus() === 'connected') {
      void this.doSubscribe()
    }

    if (this.initResolve) {
      this.initResolve({ sessionId })
      this.initResolve = null
      this.initReject = null
    }
  }

  async waitForInit(): Promise<{ sessionId: string }> {
    return this.initPromise
  }

  /** 设置初始化错误（session 启动失败时调用） */
  initError(message: string): void {
    if (this.initialized) return
    this.initialized = true
    if (this.initReject) {
      this.initReject(new Error(message))
      this.initReject = null
      this.initResolve = null
    }
    this.eventQueue.push({
      type: 'SessionTerminated',
      sessionId: this.sessionId || '',
      seq: -1,
      data: { reason: 'closed', error: { code: 'InitError', message } },
    })
    this.wakeUp()
  }

  // ─── AsyncGenerator 核心 ──────────────────────────────────────────

  /**
   * 消费整个 session 的事件流（session-scoped）。
   * 多个 turn 共享一个 consume loop，仅在以下情况终止：
   *  - 收到 SessionTerminated 帧（dead 或 closed）
   *  - 本地 close() 被调用
   */
  async *receiveEvents(): AsyncGenerator<StreamEvent, void> {
    while (true) {
      const event = this.eventQueue.shift()
      if (event) {
        yield event
        if (event.type === 'SessionTerminated') return
        continue
      }
      if (this.closed) return
      await this.waitForEvent()
    }
  }

  // ─── 写入：在已开 session 上推一条 prompt 触发一轮 turn ───────────────

  async sendPrompt(prompt: string | SDKUserMessage): Promise<void> {
    await this.initPromise
    await this.wireClient.sessionSendPrompt({ session_id: this.sessionId, prompt })
  }

  // ─── Session 控制方法 ────────────────────────────────────────────────

  async interrupt(): Promise<void> {
    await this.initPromise
    await this.wireClient.sessionInterrupt({ session_id: this.sessionId })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.wakeUp()
    this.cleanupEvent?.()
    this.cleanupStatus?.()
    if (this.initialized && this.sessionId) {
      try {
        await this.wireClient.sessionClose({ session_id: this.sessionId })
      } catch {
        /* best-effort close */
      }
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  // ─── 内部方法 ──────────────────────────────────────────────────────

  /**
   * 调用 wireClient.subscribe；失败时合成 SessionTerminated{dead} 入队。
   * 只对重连 subscribe 合成终态——首次失败留给上层（initError 路径）处理。
   */
  private async doSubscribe(): Promise<void> {
    const wasFirst = !this.firstSubscribeDone
    try {
      await this.wireClient.subscribe(this.sessionId, wasFirst ? undefined : this.lastReceivedSeq)
      this.firstSubscribeDone = true
    } catch (err) {
      if (wasFirst) {
        // 首次订阅失败由上层 initError / 业务方处理
        return
      }
      // 重连失败（最常见：daemon 已清掉 session）→ 合成 SessionTerminated{dead}
      const message = err instanceof Error ? err.message : String(err)
      this.eventQueue.push({
        type: 'SessionTerminated',
        sessionId: this.sessionId,
        seq: -1,
        data: {
          reason: 'dead',
          error: { code: 'SubscribeFailed', message },
        },
      })
      this.wakeUp()
    }
  }

  private waitForEvent(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiter = resolve
    })
  }

  private wakeUp(): void {
    if (this.waiter) {
      this.waiter()
      this.waiter = null
    }
  }
}
