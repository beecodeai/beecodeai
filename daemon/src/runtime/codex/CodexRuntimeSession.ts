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
import type { RuntimeContextUsageResult } from '../interface'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { continuationRequestedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'
import type { AppServerThreadItem } from './message-mapper'
import { convertThreadItem } from './message-mapper'
import type { CodexServerRequestEvent } from './server-request'

const TURN_STARTED_TIMEOUT_MS = 1_000

/** CodexRuntimeSession 初始化参数 */
export interface CodexSessionInit {
  sessionId: number
  /** app-server 客户端（已连接、已握手） */
  client: ManagedAppServerClient
  /** Codex thread ID */
  threadId: string
  /** model 名称 */
  model?: string
  /** reasoning effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' */
  effort?: string
  pendingNotifications?: Array<{ method?: string; params?: unknown }>
  pendingServerRequestEvents?: CodexServerRequestEvent[]
  pendingStderr?: string[]
  installNotificationHandler?: (
    handler: (notification: { method?: string; params?: unknown }) => void,
  ) => void
  installServerRequestEventHandler?: (handler: (event: CodexServerRequestEvent) => void) => void
  installStderrHandler?: (handler: (line: string) => void) => void
  interruptDescendants?: () => void | Promise<void>
}

/** Codex UserInput 类型（从 codex-app-server-client 内联，避免直接依赖内部路径） */
interface CodexUserInput {
  type: 'text'
  text: string
  text_elements: Array<unknown>
}

/** turn.start 尚未返回时缓存的 notification。 */
interface PendingNotification {
  method: string
  params: unknown
}

interface UnhandledCommand {
  processId: string
  command: string
}

interface TurnStartedWaiter {
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
  resolve: () => void
  reject: (error: Error) => void
}

interface CodexThreadTokenUsage {
  total: { totalTokens: number }
  last: { totalTokens: number }
  modelContextWindow: number | null
}

function activeTurnFoundInMismatch(message: string): string | undefined {
  const match = message.match(/expected active turn id `[^`]+` but found `([^`]+)`/)
  return match?.[1]
}

function hasNoActiveTurn(message: string): boolean {
  return message.includes('no active turn to steer') || message.includes('turn is not active')
}

export class CodexRuntimeSession extends TurnOrientedSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  readonly #client: ManagedAppServerClient
  readonly #threadId: string
  readonly #model: string
  readonly #effort: string | undefined
  readonly #interruptDescendants: () => void | Promise<void>

  /** 当前活跃 turn 的 ID（steer 的 expectedTurnId 使用） */
  #currentTurnId: string | null = null

  /** 上次 turn 开始时间戳 */
  #lastTurnAt: number | undefined

  /** turn.start 尚未返回期间的 notification；返回后一次性按序投影。 */
  #pendingNotifications: PendingNotification[] | null = null

  /** turn.start response 后等待 turn/started 确认真正可 steer 的状态。 */
  #turnStartedWaiter: TurnStartedWaiter | null = null

  /** 是否已标记为 dead（防止重复 markDead） */
  #dead = false

  /** Commands started by a turn whose terminal result has not arrived yet. */
  readonly #unhandledCommandsByTurn = new Map<string, Map<string, UnhandledCommand>>()

  /** Codex app-server 最近一次上报的当前 thread 上下文用量。 */
  #tokenUsage: CodexThreadTokenUsage | null = null

  constructor(init: CodexSessionInit) {
    super()
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.threadId
    this.#client = init.client
    this.#threadId = init.threadId
    this.#model = init.model ?? 'codex'
    this.#effort = init.effort
    this.#interruptDescendants = init.interruptDescendants ?? (() => undefined)
    const handleNotification = (notification: { method?: string; params?: unknown }) => {
      this.#handleNotification(notification as { method?: string; params?: unknown })
    }
    if (init.installNotificationHandler) {
      init.installNotificationHandler(handleNotification)
    } else {
      this.#client.onNotification(handleNotification)
    }
    init.installServerRequestEventHandler?.((event) => this.#emitServerRequestEvent(event))
    init.installStderrHandler?.((line) => this.#handleStderr(line))
    for (const notification of init.pendingNotifications ?? []) handleNotification(notification)
    for (const event of init.pendingServerRequestEvents ?? []) this.#emitServerRequestEvent(event)
    for (const line of init.pendingStderr ?? []) this.#handleStderr(line)
  }

  get lastTurnStartedAt(): number | undefined {
    return this.#lastTurnAt
  }

  /** Codex thread ID（供 session-lifecycle 持久化） */
  get threadId(): string {
    return this.#threadId
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    const usage = this.#tokenUsage
    const maxTokens = usage?.modelContextWindow ?? null
    if (!usage || maxTokens === null || maxTokens <= 0) {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Codex 尚未上报上下文窗口用量。',
      }
    }

    return {
      status: 'available',
      level: 'full',
      usage: {
        totalTokens: usage.last.totalTokens,
        maxTokens,
        rawMaxTokens: maxTokens,
        percentage: (usage.last.totalTokens / maxTokens) * 100,
        source: 'codex.thread/tokenUsage/updated',
      },
    }
  }

  // ── TurnOrientedSession 原语 ──────────────────────────────────

  /**
   * 启动一个新 turn。
   *
   * 契约：先注册 client.onEvent() 订阅，再调用 client.turn.start()，
   * 拿到 turnId 后立即返回。turn 完成由 turn/completed 事件异步通知。
   *
   * Pre-start buffer：在 turn.start 返回前保留 app-server 通知，返回后按原序投影。
   * app-server 进程一对一属于本 session，因此其后续 turn 也必须展示。
   */
  protected async launchTurn(text: string): Promise<void> {
    if (this.#dead) throw new Error('session is dead')

    this.#lastTurnAt = Date.now()

    // 全局 onNotification 是 raw 的唯一写入路径。turn.start 尚未返回时，先
    // 缓存 notification，返回后按序完成 raw/UI 投影。
    this.#pendingNotifications = []

    // ── 启动 turn ────────────────────────────────────────────────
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
      this.#flushPendingNotifications()
      throw err
    }

    if (this.#dead) throw new Error('session is dead')

    const turnId = startResponse.turn.id
    const turnStarted = this.#beginTurnStartedWaiter()
    this.#currentTurnId = turnId
    this.#armTurnStartedWaiter(turnId)
    this.#flushPendingNotifications()
    await turnStarted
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

    const steer = async (expectedTurnId: string): Promise<void> => {
      await this.#client.turn.steer({
        threadId: this.#threadId,
        input: input as never,
        expectedTurnId,
      })
    }

    const attemptedTurnId = this.#currentTurnId
    try {
      await steer(attemptedTurnId)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const foundTurnId = activeTurnFoundInMismatch(msg)
      if (foundTurnId && foundTurnId !== attemptedTurnId) {
        this.#currentTurnId = foundTurnId
        try {
          await steer(foundTurnId)
          return true
        } catch (retryErr) {
          const retryMessage = retryErr instanceof Error ? retryErr.message : String(retryErr)
          if (hasNoActiveTurn(retryMessage)) return false
          throw retryErr
        }
      }
      if (hasNoActiveTurn(msg)) return false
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
    await this.#interruptDescendants()
  }

  protected async doClose(): Promise<void> {
    this.#rejectTurnStartedWaiter(new Error('Codex session closed before turn/started'))
    this.#flushPendingNotifications()
    try {
      await this.#client.close()
    } catch {
      /* best-effort */
    } finally {
      // Keep accepting notifications emitted by app-server while close() drains
      // its stdio transport. WorkerSession waits for messages() before closing
      // the writer, so everything observed before client.close() settles stays
      // behind the final committed-watermark barrier.
      this.#dead = true
      this.#unhandledCommandsByTurn.clear()
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────

  #beginTurnStartedWaiter(): Promise<void> {
    if (this.#turnStartedWaiter) {
      throw new Error('turn/start called before the previous turn/started notification')
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: TurnStartedWaiter = {
        timer: null,
        settled: false,
        resolve: () => {
          if (waiter.settled) return
          waiter.settled = true
          if (waiter.timer) clearTimeout(waiter.timer)
          if (this.#turnStartedWaiter === waiter) this.#turnStartedWaiter = null
          resolve()
        },
        reject: (error) => {
          if (waiter.settled) return
          waiter.settled = true
          if (waiter.timer) clearTimeout(waiter.timer)
          if (this.#turnStartedWaiter === waiter) this.#turnStartedWaiter = null
          reject(error)
        },
      }
      this.#turnStartedWaiter = waiter
    })
  }

  #resolveTurnStartedWaiter(): void {
    this.#turnStartedWaiter?.resolve()
  }

  #armTurnStartedWaiter(responseTurnId: string): void {
    const waiter = this.#turnStartedWaiter
    if (!waiter || waiter.settled) return

    waiter.timer = setTimeout(() => {
      const error = new Error(
        `Codex turn/start confirmation timed out after ${TURN_STARTED_TIMEOUT_MS}ms for response turn ${responseTurnId}`,
      )
      this.pushOutput({
        raw: {
          source: 'codex-lifecycle',
          event: 'turn_started_timeout',
          threadId: this.#threadId,
          responseTurnId,
          waitedMs: TURN_STARTED_TIMEOUT_MS,
        },
        normalized: [],
        rawContentType: 'error',
      })
      waiter.reject(error)
    }, TURN_STARTED_TIMEOUT_MS)
  }

  #rejectTurnStartedWaiter(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.#turnStartedWaiter?.reject(new Error(message))
  }

  #recordUnhandledCommand(params: Record<string, unknown>): void {
    if (params.threadId !== this.#threadId || typeof params.turnId !== 'string') return
    const item = params.item as
      | {
          type?: string
          id?: string
          command?: string
          processId?: string | null
          status?: string
        }
      | undefined
    if (
      item?.type !== 'commandExecution' ||
      item.status !== 'inProgress' ||
      typeof item.id !== 'string' ||
      typeof item.processId !== 'string'
    ) {
      return
    }

    let commands = this.#unhandledCommandsByTurn.get(params.turnId)
    if (!commands) {
      commands = new Map()
      this.#unhandledCommandsByTurn.set(params.turnId, commands)
    }
    commands.set(item.id, {
      processId: item.processId,
      command: item.command ?? '',
    })
  }

  #removeUnhandledCommand(params: Record<string, unknown>): void {
    if (typeof params.turnId !== 'string') return
    const item = params.item as { type?: string; id?: string } | undefined
    if (item?.type !== 'commandExecution' || typeof item.id !== 'string') return

    const commands = this.#unhandledCommandsByTurn.get(params.turnId)
    commands?.delete(item.id)
    if (commands?.size === 0) this.#unhandledCommandsByTurn.delete(params.turnId)
  }

  #takeUnhandledCommands(turnId: string): UnhandledCommand[] {
    const commands = this.#unhandledCommandsByTurn.get(turnId)
    this.#unhandledCommandsByTurn.delete(turnId)
    return commands ? [...commands.values()] : []
  }

  #formatContinuationPrompt(commands: UnhandledCommand[]): string {
    const items = commands
      .map(({ processId, command }) => {
        const compactCommand = command.replace(/\s+/g, ' ').trim().replace(/`/g, '\\`')
        return `- sessionId: ${processId}\n  command: \`${compactCommand}\``
      })
      .join('\n\n')

    return [
      '请继续完成刚才的工作。下面的命令在上一轮结束时尚未返回最终结果：',
      '',
      items,
      '',
      '如果命令仍在运行，使用 `write_stdin` 等待或查看结果，或继续相关检查；如果已经结束，检查输出和退出码，然后继续后续工作。',
    ].join('\n')
  }

  /**
   * 在 turn/completed 已作为唯一 RuntimeOutput 写入后推进生命周期。
   */
  #finishTurnCompleted(turn: { status?: string; error?: { message?: string } | null }): void {
    if (turn.status === 'failed') {
      const errMsg = turn.error?.message ?? 'Turn failed'
      console.error(`[codex-runtime] session ${this.sessionId} turn failed:`, errMsg.slice(0, 500))
    }
    // `turn/completed` is a healthy app-server notification even when the turn
    // failed. Keep the session and thread reusable for the next user input;
    // actual app-server/stdio failures still reach markDead through messages().
    this.markTurnEnded()
    this.#currentTurnId = null
  }

  /** 将 app-server stderr 保留在 session 的 raw message store。 */
  #handleStderr(line: string): void {
    this.pushOutput({
      raw: { source: 'codex-stderr', message: line },
      normalized: [],
      rawContentType: 'stderr',
    })
  }

  /** 全部 app-server notification 的唯一 raw 捕获与 UI/lifecycle 投影路径。 */
  #handleNotification(notification: { method?: string; params?: unknown }): void {
    if (this.#dead) return

    const method = notification.method ?? 'unknown'
    if (this.#pendingNotifications) {
      this.#pendingNotifications.push({ method, params: notification.params })
      return
    }
    this.#emitNotification({ method, params: notification.params })
  }

  #emitServerRequestEvent(event: CodexServerRequestEvent): void {
    if (this.#dead) return
    this.pushOutput({ raw: event, normalized: [], rawContentType: 'unknown' })
  }

  #flushPendingNotifications(): void {
    const pending = this.#pendingNotifications
    this.#pendingNotifications = null
    for (const notification of pending ?? []) {
      this.#emitNotification(notification)
    }
  }

  #emitNotification(notification: PendingNotification): void {
    const params = (notification.params ?? {}) as Record<string, unknown>
    const method = notification.method
    const raw = { method, params: notification.params }

    if (method === 'thread/tokenUsage/updated' && params.threadId === this.#threadId) {
      const tokenUsage = params.tokenUsage as CodexThreadTokenUsage | undefined
      if (
        tokenUsage &&
        typeof tokenUsage.total?.totalTokens === 'number' &&
        typeof tokenUsage.last?.totalTokens === 'number' &&
        (typeof tokenUsage.modelContextWindow === 'number' ||
          tokenUsage.modelContextWindow === null)
      ) {
        this.#tokenUsage = tokenUsage
      }
    }

    if (method === 'turn/started' && params.threadId === this.#threadId) {
      const turn = params.turn as { id?: string } | undefined
      if (typeof turn?.id === 'string' && turn.id.length > 0) {
        this.#currentTurnId = turn.id
        this.#resolveTurnStartedWaiter()
      }
    }

    if (method === 'item/started') this.#recordUnhandledCommand(params)

    if (method === 'item/completed') {
      this.#removeUnhandledCommand(params)
      const item = params.item as AppServerThreadItem | undefined
      this.pushOutput({
        raw,
        normalized: item ? convertThreadItem(item).map(toSDKMessage) : [],
        rawContentType: 'thread_item',
      })
      return
    }

    if (method === 'turn/completed') {
      const turn = params.turn as
        | { id?: string; status?: string; error?: { message?: string } | null }
        | undefined
      const isCurrentTurn = turn?.id === this.#currentTurnId
      const commands = isCurrentTurn && turn?.id ? this.#takeUnhandledCommands(turn.id) : []
      const continuationPrompt =
        isCurrentTurn && turn?.status === 'completed' && commands.length > 0
          ? this.#formatContinuationPrompt(commands)
          : undefined
      const normalized = [
        toSDKMessage(
          turn?.status === 'completed'
            ? { type: 'result', status: 'success', text: 'Turn completed' }
            : turn?.status === 'interrupted'
              ? { type: 'interrupted' }
              : {
                  type: 'result',
                  status: 'error',
                  text: turn?.error?.message ?? 'Turn failed',
                },
        ),
      ]
      // 续跑指令：先产信号，再产终态 result（顺序保证框架在终态前缓存到续跑文本）。
      if (continuationPrompt) this.pushOutput(continuationRequestedOutput(continuationPrompt))
      this.pushOutput({
        raw,
        normalized,
        rawContentType: turn?.status === 'failed' ? 'error' : 'thread_item',
      })
      if (isCurrentTurn) this.#finishTurnCompleted(turn)
      return
    }

    this.pushOutput({
      raw,
      normalized: [],
      rawContentType: method.toLowerCase().includes('delta')
        ? 'delta_chunk'
        : method === 'error'
          ? 'error'
          : 'unknown',
    })
  }
}
