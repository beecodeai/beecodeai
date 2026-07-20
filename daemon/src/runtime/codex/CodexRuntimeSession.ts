/**
 * CodexRuntimeSession — IRuntimeSession 的 app-server 实现。
 *
 * 基于 TurnOrientedSession 共享基类，使用持久 client.onEvent() 订阅 +
 * client.turn.start() / steer() / interrupt() 实现 turn 生命周期。
 *
 * 支持 mid-turn 注入：turn 活跃期间 prompt() → steer() → 当前 turn 的下一个
 * step 边界被 LLM 消费（POC 已验证，Mimo + Responses API）。
 */

import type { ManagedAppServerClient, TurnStartResponse } from 'codex-app-server-client'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import type { AppServerThreadItem } from './message-mapper'
import { convertThreadItem } from './message-mapper'

/** CodexRuntimeSession 初始化参数 */
export interface CodexSessionInit {
  sessionId: string
  /** app-server 客户端（已连接、已握手） */
  client: ManagedAppServerClient
  /** Codex thread ID */
  threadId: string
  /** model 名称 */
  model?: string
  /** reasoning effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' */
  effort?: string
}

/** Codex UserInput 类型（从 codex-app-server-client 内联，避免直接依赖内部路径） */
interface CodexUserInput {
  type: 'text'
  text: string
  text_elements: Array<unknown>
}

/** Pre-start buffer 条目 */
interface PendingEvent {
  method: string
  params: Record<string, unknown>
}

export class CodexRuntimeSession extends TurnOrientedSession {
  readonly sessionId: string
  readonly #client: ManagedAppServerClient
  readonly #threadId: string
  readonly #model: string
  readonly #effort: string | undefined

  /** 当前活跃 turn 的 ID（steer 的 expectedTurnId 使用） */
  #currentTurnId: string | null = null

  /** 上次 turn 开始时间戳 */
  #lastTurnAt: number | undefined

  /** 当前 turn 事件订阅的取消函数列表 */
  #turnUnsubs: Array<() => void> = []

  /** 是否已标记为 dead（防止重复 markDead） */
  #dead = false

  constructor(init: CodexSessionInit) {
    super()
    this.sessionId = init.sessionId
    this.#client = init.client
    this.#threadId = init.threadId
    this.#model = init.model ?? 'codex'
    this.#effort = init.effort
    this.#client.onNotification((notification) => {
      this.#handleNotification(notification as { method?: string; params?: unknown })
    })
  }

  get lastTurnStartedAt(): number | undefined {
    return this.#lastTurnAt
  }

  /** Codex thread ID（供 session-lifecycle 持久化） */
  get threadId(): string {
    return this.#threadId
  }

  // ── TurnOrientedSession 原语 ──────────────────────────────────

  /**
   * 启动一个新 turn。
   *
   * 契约：先注册 client.onEvent() 订阅，再调用 client.turn.start()，
   * 拿到 turnId 后立即返回。turn 完成由 turn/completed 事件异步通知。
   *
   * Pre-start buffer：复制 SDK TurnStreamCollector 语义 —
   * 只缓冲当前 threadId 的事件，replay 时只处理当前 turnId 的事件。
   */
  protected async launchTurn(text: string): Promise<void> {
    if (this.#dead) throw new Error('session is dead')

    this.#lastTurnAt = Date.now()

    // ── 1. Pre-start buffer ──────────────────────────────────────
    const pending: PendingEvent[] = []
    let startResolved = false
    let resolvedTurnId: string | null = null

    const bufferIfPending = (method: string, params: Record<string, unknown>): void => {
      if (!startResolved) {
        // 只缓冲当前 threadId 的事件（同 client 上可能有其他 thread 的通知）
        const eventThreadId = params.threadId as string | undefined
        if (eventThreadId !== this.#threadId) return
        pending.push({ method, params })
      }
    }

    // ── 2. 注册持久事件订阅（在 turn.start 之前） ───────────────
    const unsubs: Array<() => void> = []

    unsubs.push(
      this.#client.onEvent('item/completed', (ev) => {
        if (this.#dead) return

        const item = ev.params.item as AppServerThreadItem
        if (!item) return

        bufferIfPending(ev.method, ev.params as Record<string, unknown>)

        if (!startResolved) return
        // 只处理当前 turn
        if (ev.params.turnId !== resolvedTurnId) return

        const rms = convertThreadItem(item)
        this.pushOutput({
          raw: { method: ev.method, params: ev.params },
          normalized: rms.map(toSDKMessage),
          rawContentType: 'thread_item',
        })
      }),
    )

    unsubs.push(
      this.#client.onEvent('turn/completed', (ev) => {
        if (this.#dead) return

        const turn = ev.params.turn as { status?: string; error?: { message?: string } | null }

        bufferIfPending(ev.method, ev.params as Record<string, unknown>)

        if (!startResolved) return
        if (ev.params.threadId !== this.#threadId) return
        // 只处理当前 turn
        if (ev.params.turn.id !== resolvedTurnId) return

        this.#handleTurnCompleted(turn, { method: ev.method, params: ev.params })
      }),
    )

    unsubs.push(
      this.#client.onEvent('turn/started', (ev) => {
        if (this.#dead) return
        bufferIfPending(ev.method, ev.params as Record<string, unknown>)
      }),
    )

    this.#turnUnsubs = unsubs

    // ── 3. 启动 turn ────────────────────────────────────────────
    const input: CodexUserInput[] = [{ type: 'text', text, text_elements: [] }]
    let startResponse: TurnStartResponse

    try {
      startResponse = await this.#client.turn.start({
        threadId: this.#threadId,
        input: input as never,
        ...(this.#effort
          ? {
              effort: this.#effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh',
            }
          : {}),
      })
    } catch (err) {
      // start 失败 → 清理订阅
      for (const u of unsubs) u()
      this.#turnUnsubs = []
      throw err
    }

    const turnId = startResponse.turn.id
    this.#currentTurnId = turnId
    resolvedTurnId = turnId
    startResolved = true

    // ── 4. Replay pre-start buffer ──────────────────────────────
    // 只处理当前 turnId 的事件（buffer 阶段已过滤 threadId，这里再过滤 turnId）
    for (const ev of pending) {
      const evTurnId = (ev.params.turnId ?? (ev.params.turn as { id?: string })?.id) as
        | string
        | undefined
      if (evTurnId && evTurnId !== turnId) continue

      switch (ev.method) {
        case 'item/completed': {
          const item = ev.params.item as AppServerThreadItem
          if (!item) break
          const rms = convertThreadItem(item)
          this.pushOutput({
            raw: { method: ev.method, params: ev.params },
            normalized: rms.map(toSDKMessage),
            rawContentType: 'thread_item',
          })
          break
        }
        case 'turn/completed': {
          const turnCompleted = ev.params.turn as {
            status?: string
            error?: { message?: string } | null
          }
          // 用统一的 handleTurnCompleted，确保 unsubscribe 不会被遗漏
          this.#handleTurnCompleted(turnCompleted, { method: ev.method, params: ev.params })
          break
        }
        case 'turn/started':
          // noop — 我们已经有了 turnId
          break
      }
    }

    pending.length = 0
  }

  /**
   * 注入一条消息到当前活跃 turn。
   *
   * 乐观锁：expectedTurnId 必须匹配当前活跃 turn 的 ID。
   *
   * @returns true = 注入成功; false = turn 已结束（竞态），基类兜底 launchTurn
   * @throws 传输错误 / 协议错误 / invalid input → 不应该被 catch 为 false
   */
  protected async steer(text: string): Promise<boolean> {
    if (!this.#currentTurnId) return false

    const input: CodexUserInput[] = [{ type: 'text', text, text_elements: [] }]

    try {
      await this.#client.turn.steer({
        threadId: this.#threadId,
        input: input as never,
        expectedTurnId: this.#currentTurnId,
      })
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // 只有明确的 optimistic lock 失败才返回 false 触发 fallback
      if (
        msg.includes('no active turn to steer') ||
        msg.includes('expected turn') ||
        msg.includes('stale') ||
        msg.includes('not active')
      ) {
        return false
      }
      throw err
    }
  }

  protected async doInterrupt(): Promise<void> {
    if (!this.#currentTurnId) return
    try {
      await this.#client.turn.interrupt({
        threadId: this.#threadId,
        turnId: this.#currentTurnId,
      })
    } catch {
      // best-effort — turn 可能已经结束了
    }
  }

  protected async doClose(): Promise<void> {
    this.#dead = true
    this.#unsubscribeTurn()
    try {
      await this.#client.close()
    } catch {
      /* best-effort */
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────

  /**
   * 统一处理 turn/completed 事件。
   *
   * completed / interrupted → push result → markTurnEnded
   * failed → push error result → markDead
   *
   * 所有路径统一调用 #finishTurn() 清理订阅 + 清 currentTurnId。
   */
  #handleTurnCompleted(
    turn: { status?: string; error?: { message?: string } | null },
    raw: unknown,
  ): void {
    if (turn.status === 'completed') {
      const msg = toSDKMessage({ type: 'result', status: 'success', text: 'Turn completed' })
      this.pushOutput({
        raw,
        normalized: [msg],
        rawContentType: 'thread_item',
      })
      this.markTurnEnded()
    } else if (turn.status === 'interrupted') {
      const msg = toSDKMessage({ type: 'interrupted' })
      this.pushOutput({
        raw,
        normalized: [msg],
        rawContentType: 'thread_item',
      })
      this.markTurnEnded()
    } else {
      const errMsg = turn.error?.message ?? 'Turn failed'
      console.error(`[codex-runtime] session ${this.sessionId} turn failed:`, errMsg.slice(0, 500))
      const msg = toSDKMessage({ type: 'result', status: 'error', text: errMsg })
      this.pushOutput({
        raw,
        normalized: [msg],
        rawContentType: 'error',
      })
      this.#dead = true
      this.markDead(errMsg)
    }

    this.#finishTurn()
  }

  /** 清理当前 turn 的订阅和状态 */
  #finishTurn(): void {
    this.#unsubscribeTurn()
    this.#currentTurnId = null
  }

  /** 将不投影 UI 的 app-server notification 作为 raw 事实保留。 */
  #handleNotification(notification: { method?: string; params?: unknown }): void {
    if (this.#dead) return

    const method = notification.method ?? 'unknown'
    // item/completed 和 turn/completed 由 onEvent 负责生命周期及 UI 投影；
    // 这里只避免为同一上游事件写入第二条 raw。
    if (method === 'item/completed' || method === 'turn/completed') return

    this.pushOutput({
      raw: { method, params: notification.params },
      normalized: [],
      rawContentType: method.toLowerCase().includes('delta') ? 'delta_chunk' : 'unknown',
    })
  }

  #unsubscribeTurn(): void {
    for (const u of this.#turnUnsubs) {
      try {
        u()
      } catch {
        /* ignore */
      }
    }
    this.#turnUnsubs = []
  }
}
