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
   * Pre-start buffer：start 响应返回前缓冲事件 by threadId，
   * resolve 后 replayByTurnId — 防止 fast turn 场景丢事件。
   */
  protected async launchTurn(text: string): Promise<void> {
    if (this.#dead) throw new Error('session is dead')

    this.#lastTurnAt = Date.now()

    // ── 1. Pre-start buffer ──────────────────────────────────────
    const pending: Array<{
      method: string
      params: Record<string, unknown>
    }> = []
    let startResolved = false
    let resolvedTurnId: string | null = null

    const bufferIfPending = (method: string, params: Record<string, unknown>): void => {
      if (!startResolved) {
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
        for (const rm of rms) {
          this.pushOutput(toSDKMessage(rm))
        }
      }),
    )

    unsubs.push(
      this.#client.onEvent('turn/completed', (ev) => {
        if (this.#dead) return

        const turn = ev.params.turn as { status?: string; error?: { message?: string } | null }

        bufferIfPending(ev.method, ev.params as Record<string, unknown>)

        if (!startResolved) return
        if (ev.params.threadId !== this.#threadId) return
        if (turn.status && resolvedTurnId) {
          // 检查是否是当前 turn
          if (ev.params.turn.id !== resolvedTurnId) return
        }

        if (turn.status === 'completed') {
          this.pushOutput(
            toSDKMessage({
              type: 'result',
              status: 'success',
              text: 'Turn completed',
            }),
          )
          this.markTurnEnded()
        } else if (turn.status === 'interrupted') {
          this.pushOutput(toSDKMessage({ type: 'interrupted' }))
          this.markTurnEnded()
        } else {
          // failed
          const errMsg = turn.error?.message ?? 'Turn failed'
          console.error(
            `[codex-runtime] session ${this.sessionId} turn failed:`,
            errMsg.slice(0, 500),
          )
          this.pushOutput(
            toSDKMessage({
              type: 'result',
              status: 'error',
              text: errMsg,
            }),
          )
          this.#dead = true
          this.markDead()
        }

        // 清理当前 turn 订阅
        this.#unsubscribeTurn()
        this.#currentTurnId = null
      }),
    )

    unsubs.push(
      this.#client.onEvent('turn/started', (ev) => {
        if (this.#dead) return
        bufferIfPending(ev.method, ev.params as Record<string, unknown>)
      }),
    )

    // 额外事件 — ignored but logged for debugging
    const ignoredMethods = new Set([
      'item/started',
      'item/agentMessage/delta',
      'item/reasoning/textDelta',
      'item/reasoning/summaryTextDelta',
      'item/reasoning/summaryPartAdded',
      'item/commandExecution/outputDelta',
      'item/fileChange/outputDelta',
      'turn/diff/updated',
      'turn/plan/updated',
    ])

    for (const method of ignoredMethods) {
      unsubs.push(
        this.#client.onEvent(method as Parameters<ManagedAppServerClient['onEvent']>[0], () => {
          // noop — events are logged via onNotification in CodexRuntime
        }),
      )
    }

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
    for (const ev of pending) {
      switch (ev.method) {
        case 'item/completed': {
          const item = ev.params.item as AppServerThreadItem
          const rms = convertThreadItem(item)
          for (const rm of rms) {
            this.pushOutput(toSDKMessage(rm))
          }
          break
        }
        case 'turn/completed': {
          // 如果 turn 在 start 响应返回前就完成了（fast turn），
          // turn/completed handler 已在上面注册，这里不重复处理
          // 但需要确保状态正确：如果没有别的 item 处理过，直接标记完成
          const tp = ev.params as { turn?: { status?: string } }
          if (tp.turn?.status === 'completed' || tp.turn?.status === 'interrupted') {
            if (tp.turn.status === 'interrupted') {
              this.pushOutput(toSDKMessage({ type: 'interrupted' }))
            } else {
              this.pushOutput(
                toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                }),
              )
            }
            this.markTurnEnded()
            this.#currentTurnId = null
          }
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
      // 只有 "no active turn" / "expectedTurnId mismatch" 这类乐观锁失败
      // 才返回 false 触发 fallback launchTurn
      if (
        msg.includes('no active turn') ||
        msg.includes('expected') ||
        msg.includes('turn') ||
        msg.includes('steer')
      ) {
        // 可能是乐观锁失败 — 检查是否是明确的 steer 相关错误
        if (
          msg.includes('no active turn to steer') ||
          msg.includes('expected turn') ||
          msg.includes('stale') ||
          msg.includes('not active')
        ) {
          return false
        }
        // 不够明确的错误消息 → 也可能是传输错误，保守一点 throw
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
