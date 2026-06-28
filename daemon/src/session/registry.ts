/**
 * SessionRegistry — v4.2 session-scoped 注册中心
 *
 * 一个 sessionId ↔ 一个 LongLivedSession + 一个 TurnQueue<TaskEvent> + 一个 SessionStreamBuffer。
 *
 * 顶层 API：
 *  - openSession({sessionId, agentId, taskId, options, ...}) → 创建 session + TurnQueue + 消费层
 *  - enqueue(sessionId, event) → push TaskEvent 到 session 的 TurnQueue（双写用）
 *  - interrupt(sessionId) → 中断当前 turn
 *  - close(sessionId) → 关闭 session + TurnQueue

 *
 * 事件驱动模型（详见 docs/discuss-20260616-event-driven-turn-queue.md）：
 *  - TurnQueue 存原始 TaskEvent（不是 SDKUserMessage）
 *  - consumeEvents 转换层负责：批量 drainAll + 过滤 author=self + 更新消费点 + 格式化
 *  - 写入端（handleTaskEvent）通过 enqueue 推事件，不过滤
 */

import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { getIdleTimeoutMs } from '../env-config'
import { RpcError } from '../errors'
import type { TaskEvent } from '../schemas/task-events'
import { consumeEvents } from '../services/event-consumer'
import type { FirstPromptContext } from '../services/event-formatter'
import type { SessionStreamBufferManagerOptions } from './buffer'
import { type SessionStreamBuffer, SessionStreamBufferManager } from './buffer'
import type { QueryFactory } from './sdk-adapter'
import { LongLivedSession } from './sdk-adapter'
import type { TurnSink } from './turn-executor'
import { makeSinkEvents } from './turn-executor'
import { TurnQueue } from './turn-queue'

export type SessionEntryStatus =
  | 'preparing'
  | 'opening'
  | 'idle'
  | 'turn-running'
  | 'turn-error'
  | 'closing'

export interface SessionEntry {
  sessionId: string
  agentId: string
  taskId: string
  session: LongLivedSession
  /** per-session 事件队列（存原始 TaskEvent） */
  turnQueue: TurnQueue<TaskEvent>
  buffer: SessionStreamBuffer
  status: SessionEntryStatus
  /** 'opening' 状态期间的 async 操作（供并发调用 await） */
  openingPromise?: Promise<void>
  /** 最近一次 turn 开始的时间戳 */
  lastTurnAt?: number
  /** 任何活跃事件（RPC、touch）的最近时间戳，用于 idle TTL */
  lastActiveAt: number
}

export interface SessionRegistryOptions {
  /** SessionStreamBuffer 的截断策略 */
  buffer?: SessionStreamBufferManagerOptions
  /** idle 自动关闭超时；未指定时从 env 读取；<=0 关闭 idle TTL */
  idleTimeoutMs?: number
  /** 测试可注入；默认 Date.now */
  now?: () => number
  /**
   * Session 死亡回调（SDK spawn 失败、consumer 抛错等）。
   * 由上层（server.ts）注册，用于清理 DB 状态并广播。
   */
  onSessionDead?: (sessionId: string, error: { code: string; message: string }) => void
  /**
   * 状态变更回调（任何 registry 状态转换时触发）。
   * 由上层（server.ts）注册，用于派生 status 广播 session.updated。
   */
  onStatusChange?: (sessionId: string, newStatus: SessionEntryStatus) => void
}

interface OpenSessionArgs {
  sessionId: string
  /** Claude SDK Options（Claude 路径使用） */
  options?: Options
  /** Route S: IRuntimeSession 代理（Codex 等非 Claude Runtime 使用） */
  runtimeSession?: import('../runtime/interface').IRuntimeSession
  /** Runtime 类型（写入 sessions.runtime_type），Claude 路径默认 'claude' */
  runtimeType?: string
  /** Route S: 预先构建的 TurnQueue（由调用方创建，skip 内部 queue 创建） */
  turnQueue?: TurnQueue<TaskEvent>
  /** 外部传入的 prompt 流（测试用：可注入 mock async iterable） */
  prompt?: AsyncIterable<SDKUserMessage>
  /** 当前 session 的 agentId（事件驱动模式必传） */
  agentId?: string
  /** 当前 session 的 taskId */
  taskId?: string
  /** 首批事件的上下文（Task/Agent/Repo 信息），用于 buildFirstPrompt */
  firstPromptContext?: FirstPromptContext
  /** 启动时拉取的历史事件（已按 id 升序排列，事件驱动模式用） */
  initialEvents?: TaskEvent[]
  /** 可注入工厂（测试用）；默认使用 SDK 真实 query() */
  queryFactory?: QueryFactory
}

export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>()
  private readonly buffers: SessionStreamBufferManager
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly idleTimeoutMs: number
  private readonly now: () => number
  private readonly onSessionDead?: (
    sessionId: string,
    error: { code: string; message: string },
  ) => void
  private readonly onStatusChange?: (sessionId: string, newStatus: SessionEntryStatus) => void

  constructor(opts: SessionRegistryOptions = {}) {
    this.buffers = new SessionStreamBufferManager(opts.buffer ?? {})
    this.idleTimeoutMs = opts.idleTimeoutMs ?? getIdleTimeoutMs()
    this.now = opts.now ?? Date.now
    this.onSessionDead = opts.onSessionDead
    this.onStatusChange = opts.onStatusChange
  }

  get activeCount(): number {
    return this.entries.size
  }

  get(sessionId: string): SessionEntry | undefined {
    return this.entries.get(sessionId)
  }

  /**
   * 注册占位 entry（只创建 buffer，不创建 TurnQueue 和 LongLivedSession）。
   *
   * 用于 session.created 广播前，让 subscribe 能立即成功。
   * 后续由 openSession 复用此 entry 并填充完整字段。
   */
  registerPlaceholder(sessionId: string): SessionEntry {
    if (this.entries.has(sessionId)) {
      throw new RpcError('InvalidParams', `Session already exists: ${sessionId}`)
    }

    const buffer = this.buffers.create(sessionId)
    const entry: SessionEntry = {
      sessionId,
      agentId: '',
      taskId: '',
      session: null as unknown as LongLivedSession,
      turnQueue: null as unknown as TurnQueue<TaskEvent>,
      buffer,
      status: 'preparing',
      lastActiveAt: this.now(),
    }
    this.entries.set(sessionId, entry)
    this.scheduleIdleCheck(sessionId)
    return entry
  }

  /**
   * 创建并启动一个新 session。
   *
   * 流程：
   * 1. 检查是否有占位 entry（preparing 状态），有则复用
   * 2. 创建 TurnQueue<TaskEvent>
   * 3. 把 initialEvents（拉好的历史）push 到 TurnQueue
   * 4. 创建 consumeEvents 转换层（产出 SDKUserMessage）
   * 5. 创建 LongLivedSession({ prompt: consumeEvents, options }) + start
   * 6. 注册 entry（含 turnQueue 引用，供 enqueue 用）
   */
  openSession(args: OpenSessionArgs): SessionEntry {
    const existing = this.entries.get(args.sessionId)

    // 如果有占位 entry（status 为 preparing 或 opening），复用它
    if (existing && (existing.status === 'preparing' || existing.status === 'opening')) {
      existing.agentId = args.agentId ?? ''
      existing.taskId = args.taskId ?? ''

      // 1. 创建或复用 TurnQueue
      const turnQueue = args.turnQueue ?? new TurnQueue<TaskEvent>()

      // 2. push 历史事件（仅在未预填充时；Route S 路径调用方已填充）
      const initialEvents = args.initialEvents ?? []
      for (const event of initialEvents) {
        turnQueue.push(event)
      }
      existing.turnQueue = turnQueue

      // 延迟绑定 session / entry 引用
      const refs: { session?: LongLivedSession; entry?: SessionEntry } = { entry: existing }

      // 3. 确定 prompt 流
      let promptStream: AsyncIterable<SDKUserMessage>
      if (args.prompt) {
        promptStream = args.prompt
      } else if (args.runtimeSession) {
        // Route S: prompt 流已通过 runtime.createSession() 注入，此处不需要
        promptStream = {
          [Symbol.asyncIterator]: async function* () {
            // no-op — input 已由 runtimeSession 内部消费
          },
        }
      } else if (args.agentId && args.firstPromptContext) {
        promptStream = consumeEvents({
          sessionId: args.sessionId,
          agentId: args.agentId,
          turnQueue,
          firstPromptContext: args.firstPromptContext,
          onTurnStart: () => {
            const entry = refs.entry
            const session = refs.session
            if (entry && (entry.status === 'idle' || entry.status === 'turn-error')) {
              entry.status = 'turn-running'
              entry.lastTurnAt = this.now()
              this.onStatusChange?.(entry.sessionId, 'turn-running')
            }
            session?.markTurnStart()
          },
        })
      } else {
        promptStream = {
          [Symbol.asyncIterator]: async function* () {
            yield undefined as unknown as SDKUserMessage
          },
        }
      }

      // 4. 创建 LongLivedSession + start
      const sink = this.makeBufferSink(existing)
      const session = this.makeLongLivedSession(args, promptStream, sink)
      session.start()
      existing.session = session
      refs.session = session

      // 5. 更新状态
      existing.status = 'idle'
      this.scheduleIdleCheck(args.sessionId)
      this.onStatusChange?.(args.sessionId, 'idle')
      return existing
    } else if (existing) {
      if (existing.status === 'closing') {
        throw new RpcError('InvalidParams', `Session is closing: ${args.sessionId}`)
      }
      throw new RpcError('InvalidParams', `Session already exists: ${args.sessionId}`)
    }

    // 正常创建新 entry

    // 1. 创建或复用 TurnQueue
    const turnQueue = args.turnQueue ?? new TurnQueue<TaskEvent>()

    // 2. push 历史事件
    const initialEvents = args.initialEvents ?? []
    for (const event of initialEvents) {
      turnQueue.push(event)
    }

    // 延迟绑定 session / entry 引用：consumeEvents 的 onTurnStart 回调需要访问
    // 它们，但它们要在 consumeEvents 之后才能创建。用闭包捕获，下面填充。
    const refs: { session?: LongLivedSession; entry?: SessionEntry } = {}

    // 3. 确定 prompt 流：
    //    - 测试可能直接传入 prompt AsyncIterable（绕过事件驱动机制）
    //    - 生产路径由 consumeEvents 从 TurnQueue 消费 TaskEvent 生成
    //    - Route S: runtimeSession 已消费 input 流，此处无需 prompt
    let promptStream: AsyncIterable<SDKUserMessage>
    if (args.prompt) {
      promptStream = args.prompt
    } else if (args.runtimeSession) {
      promptStream = {
        [Symbol.asyncIterator]: async function* () {
          // no-op — input 已由 runtimeSession 内部消费
        },
      }
    } else if (args.agentId && args.firstPromptContext) {
      promptStream = consumeEvents({
        sessionId: args.sessionId,
        agentId: args.agentId,
        turnQueue,
        firstPromptContext: args.firstPromptContext,
        // 在 yield 给 SDK 前标记 turn 开始：
        //  - LongLivedSession.status 切到 'turn-running'（让 interrupt/lastTurnAt 正确）
        //  - SessionEntry.status 同步（让 subscribe-response 反映真实状态）
        //  - 更新 lastTurnAt（监控 / idle TTL 用）
        onTurnStart: () => {
          const entry = refs.entry
          const session = refs.session
          if (entry && (entry.status === 'idle' || entry.status === 'turn-error')) {
            entry.status = 'turn-running'
            entry.lastTurnAt = this.now()
            this.onStatusChange?.(entry.sessionId, 'turn-running')
          }
          session?.markTurnStart()
        },
      })
    } else {
      // 兜底：空流（不应出现在生产路径，仅防御性）
      promptStream = {
        [Symbol.asyncIterator]: async function* () {
          yield undefined as unknown as SDKUserMessage
        },
      }
    }

    const buffer = this.buffers.create(args.sessionId)
    const entry: SessionEntry = {
      sessionId: args.sessionId,
      agentId: args.agentId ?? '',
      taskId: args.taskId ?? '',
      session: null as unknown as LongLivedSession,
      turnQueue,
      buffer,
      status: 'idle',
      lastActiveAt: this.now(),
    }
    refs.entry = entry

    // 4. 创建 LongLivedSession + start
    const sink = this.makeBufferSink(entry)
    const session = this.makeLongLivedSession(args, promptStream, sink)
    session.start()
    entry.session = session
    refs.session = session

    // 5. 注册 entry
    this.entries.set(args.sessionId, entry)
    this.scheduleIdleCheck(args.sessionId)
    this.onStatusChange?.(args.sessionId, 'idle')
    return entry
  }

  /**
   * 推送 TaskEvent 到 session 的 TurnQueue（双写用）。
   *
   * 语义：
   *  - session 存在 → push（不过滤，消费时再过滤）
   *  - session 不存在（未创建 / 已关闭）→ 静默跳过（创建时会拉历史）
   *  - session 为占位 entry（preparing 状态，turnQueue 为 null）→ 静默跳过
   */
  enqueue(sessionId: string, event: TaskEvent): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (entry.status === 'closing' || entry.status === 'opening') return
    if (!entry.turnQueue) return
    entry.turnQueue.push(event)
    this.touch(sessionId)
  }

  async interrupt(sessionId: string): Promise<void> {
    const entry = this.requireEntry(sessionId)
    if (entry.status === 'preparing' || entry.status === 'opening') {
      throw new RpcError('SessionNotReady', `Session ${sessionId} is still ${entry.status}`)
    }
    this.touch(sessionId)
    await entry.session.interrupt()
  }

  async close(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (entry.status === 'preparing' || entry.status === 'opening') {
      console.log(
        `[session-registry] closing ${entry.status} session ${sessionId} (SDK not yet started)`,
      )
    }
    entry.status = 'closing'
    this.onStatusChange?.(sessionId, 'closing')
    this.clearIdleTimer(sessionId)

    // 先在 buffer 写入 SessionTerminated{closed}，让订阅者识别"主动关闭"
    entry.buffer.append({
      kind: 'terminal',
      reason: 'closed',
      sessionId,
    })
    entry.buffer.markCompleted()

    // 关闭 TurnQueue → consumeEvents 的 drainAll 返回 [] → SDK for-await 自然结束
    if (entry.turnQueue) {
      entry.turnQueue.close()
    }

    if (entry.session) {
      try {
        await entry.session.close()
      } catch {
        // ignore
      }
    }
    this.entries.delete(sessionId)
    this.buffers.remove(sessionId)
  }

  /** 刷新活跃时间戳（任意 RPC / WS 事件都应调用一次） */
  touch(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    entry.lastActiveAt = this.now()
    this.scheduleIdleCheck(sessionId)
  }

  /**
   * 标记 turn 开始 — 更新 entry 状态并广播。
   *
   * 供 Route S 路径（Codex 等）的 consumeEvents onTurnStart 回调使用。
   * Claude 路径在 registry 内部 consumeEvents 中已自行处理。
   */
  markTurnRunning(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (entry.status === 'idle' || entry.status === 'turn-error') {
      entry.status = 'turn-running'
      entry.lastTurnAt = this.now()
    }
    entry.lastActiveAt = this.now()
    this.scheduleIdleCheck(sessionId)
    this.onStatusChange?.(sessionId, entry.status)
    entry.session?.markTurnStart()
  }

  // ─── 内部：sink + status 协同 ───────────────────────────────────────

  /**
   * 根据 args 选择创建 LongLivedSession 的路径：
   * - runtimeSession 存在 → Route S（Codex 等非 Claude Runtime）
   * - 否则 → Claude 兼容路径（Options + prompt 直接创建 SDK query）
   */
  private makeLongLivedSession(
    args: OpenSessionArgs,
    promptStream: AsyncIterable<SDKUserMessage>,
    sink: TurnSink,
  ): LongLivedSession {
    if (args.runtimeSession) {
      return new LongLivedSession({
        sessionId: args.sessionId,
        runtimeSession: args.runtimeSession,
        events: makeSinkEvents(sink),
      })
    }
    return new LongLivedSession({
      sessionId: args.sessionId,
      options: args.options!,
      prompt: promptStream,
      events: makeSinkEvents(sink),
      queryFactory: args.queryFactory,
    })
  }

  private makeBufferSink(entry: SessionEntry): TurnSink {
    return {
      onSdkMessage: (msg: SDKMessage) => {
        entry.buffer.append({ kind: 'sdk', data: msg })
      },
      onTerminal: (info) => {
        if (info.status === 'error') {
          const errorInfo = {
            code: String(info.error.code),
            message: info.error.message,
          }
          entry.buffer.append({
            kind: 'terminal',
            reason: 'dead',
            sessionId: entry.sessionId,
            error: errorInfo,
          })
          entry.buffer.markCompleted()
          this.clearIdleTimer(entry.sessionId)
          this.entries.delete(entry.sessionId)
          this.buffers.remove(entry.sessionId)
          console.error(
            `[session-registry] session ${entry.sessionId} died: ${info.error.code} ${info.error.message}`,
          )
          if (info.cause instanceof Error && info.cause.stack) {
            console.error(`[session-registry] cause stack:\n${info.cause.stack}`)
          } else if (info.cause !== undefined) {
            console.error('[session-registry] cause:', info.cause)
          }
          this.onSessionDead?.(entry.sessionId, errorInfo)
        } else {
          entry.status = info.status === 'turn-error' ? 'turn-error' : 'idle'
          this.onStatusChange?.(entry.sessionId, entry.status)
        }
      },
    }
  }

  // ─── 内部：idle TTL ────────────────────────────────────────────────

  private scheduleIdleCheck(sessionId: string): void {
    if (this.idleTimeoutMs <= 0) return
    this.clearIdleTimer(sessionId)
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId)
      const entry = this.entries.get(sessionId)
      if (!entry) return
      if (entry.status === 'closing') return
      void this.close(sessionId).catch(() => {
        /* best-effort close */
      })
    }, this.idleTimeoutMs)
    this.idleTimers.set(sessionId, timer)
  }

  private clearIdleTimer(sessionId: string): void {
    const t = this.idleTimers.get(sessionId)
    if (t) {
      clearTimeout(t)
      this.idleTimers.delete(sessionId)
    }
  }

  private requireEntry(sessionId: string): SessionEntry {
    const entry = this.entries.get(sessionId)
    if (!entry) {
      throw new RpcError('SessionNotFound', `Session not found: ${sessionId}`)
    }
    return entry
  }
}
