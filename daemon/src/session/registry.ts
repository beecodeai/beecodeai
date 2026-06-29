/**
 * SessionRegistry — session-scoped 注册中心
 *
 * 一个 sessionId ↔ 一个 LongLivedSession + 一个 TurnQueue<TaskEvent> + 一个 SessionStreamBuffer。
 * 类型定义见 types.ts，sink/工厂见 sink-factory.ts，idle 定时器见 idle-timer.ts。
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { getIdleTimeoutMs } from '../env-config'
import { RpcError } from '../errors'
import type { TaskEvent } from '../schemas/task-events'
import { consumeEvents } from '../services/event-consumer'
import { SessionStreamBufferManager } from './buffer'
import { IdleTimerManager } from './idle-timer'
import { createBufferSink, createLongLivedSession } from './sink-factory'
import { TurnQueue } from './turn-queue'
import type {
  OpenSessionArgs,
  SessionEntry,
  SessionEntryStatus,
  SessionRegistryOptions,
} from './types'

export type { SessionEntry, SessionEntryStatus, SessionRegistryOptions } from './types'

export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>()
  private readonly buffers: SessionStreamBufferManager
  private readonly idleTimers: IdleTimerManager
  private readonly now: () => number
  private readonly onSessionDead?: (
    sessionId: string,
    error: { code: string; message: string },
  ) => void
  private readonly onSessionClosed?: (sessionId: string) => void
  private readonly onStatusChange?: (sessionId: string, newStatus: SessionEntryStatus) => void

  constructor(opts: SessionRegistryOptions = {}) {
    this.buffers = new SessionStreamBufferManager(opts.buffer ?? {})
    this.idleTimers = new IdleTimerManager(opts.idleTimeoutMs ?? getIdleTimeoutMs())
    this.now = opts.now ?? Date.now
    this.onSessionDead = opts.onSessionDead
    this.onSessionClosed = opts.onSessionClosed
    this.onStatusChange = opts.onStatusChange
  }

  get activeCount(): number {
    return this.entries.size
  }

  get(sessionId: string): SessionEntry | undefined {
    return this.entries.get(sessionId)
  }

  /** 注册占位 entry（只创建 buffer，不创建 TurnQueue 和 LongLivedSession）。 */
  registerPlaceholder(sessionId: string): SessionEntry {
    if (this.entries.has(sessionId)) {
      throw new RpcError('InvalidParams', `Session already exists: ${sessionId}`)
    }

    const buffer = this.buffers.create(sessionId)
    const entry: SessionEntry = {
      sessionId,
      agentId: '',
      taskId: '',
      session: null as never,
      turnQueue: null as never,
      buffer,
      status: 'preparing',
      lastActiveAt: this.now(),
    }
    this.entries.set(sessionId, entry)
    this.scheduleIdleCheck(sessionId)
    return entry
  }

  /** 创建并启动一个新 session（复用占位 entry 或新建）。 */
  openSession(args: OpenSessionArgs): SessionEntry {
    const existing = this.entries.get(args.sessionId)

    // 如果有占位 entry（status 为 preparing 或 opening），复用它
    if (existing && (existing.status === 'preparing' || existing.status === 'opening')) {
      existing.agentId = args.agentId ?? ''
      existing.taskId = args.taskId ?? ''
      return this.startSession(existing, args)
    } else if (existing) {
      if (existing.status === 'closing') {
        throw new RpcError('InvalidParams', `Session is closing: ${args.sessionId}`)
      }
      throw new RpcError('InvalidParams', `Session already exists: ${args.sessionId}`)
    }

    // 正常创建新 entry
    const turnQueue = args.turnQueue ?? new TurnQueue<TaskEvent>()
    const buffer = this.buffers.create(args.sessionId)
    const entry: SessionEntry = {
      sessionId: args.sessionId,
      agentId: args.agentId ?? '',
      taskId: args.taskId ?? '',
      session: null as never,
      turnQueue,
      buffer,
      status: 'idle',
      lastActiveAt: this.now(),
    }
    this.entries.set(args.sessionId, entry)
    return this.startSession(entry, args)
  }

  /**
   * 共享的 session 启动流程（openSession 内部复用）。
   * 创建 TurnQueue（如未提供）、push 历史事件、构建 prompt 流、创建 session + sink 并启动。
   */
  private startSession(entry: SessionEntry, args: OpenSessionArgs): SessionEntry {
    const turnQueue = args.turnQueue ?? entry.turnQueue ?? new TurnQueue<TaskEvent>()
    for (const event of args.initialEvents ?? []) {
      turnQueue.push(event)
    }
    entry.turnQueue = turnQueue
    const refs: { session?: import('./sdk-adapter').LongLivedSession; entry?: SessionEntry } = {
      entry,
    }
    const promptStream = this.buildPromptStream(args, turnQueue, refs)
    const sink = createBufferSink(entry, this.makeSinkCleanup())
    const session = createLongLivedSession(args, promptStream, sink)
    session.start()
    entry.session = session
    refs.session = session
    entry.status = 'idle'
    this.scheduleIdleCheck(args.sessionId)
    this.onStatusChange?.(args.sessionId, 'idle')
    return entry
  }

  /** 推送 TaskEvent 到 session 的 TurnQueue（双写用；不存在则静默跳过）。 */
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
    this.idleTimers.cancel(sessionId)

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

    // 通知上层更新 DB 的 ended_at（与 onSessionDead 互斥）
    this.onSessionClosed?.(sessionId)
  }

  /** 刷新活跃时间戳（任意 RPC / WS 事件都应调用一次） */
  touch(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    entry.lastActiveAt = this.now()
    this.scheduleIdleCheck(sessionId)
  }

  /** 标记 turn 开始 — 更新 entry 状态并广播（Route S 路径用）。 */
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

  /** 根据 args 确定 prompt 流源（直接传入 / runtimeSession / consumeEvents / 兜底空流）。 */
  private buildPromptStream(
    args: OpenSessionArgs,
    turnQueue: TurnQueue<TaskEvent>,
    refs: { session?: import('./sdk-adapter').LongLivedSession; entry?: SessionEntry },
  ): AsyncIterable<SDKUserMessage> {
    if (args.prompt) {
      return args.prompt
    }
    if (args.runtimeSession) {
      return {
        [Symbol.asyncIterator]: async function* () {
          // no-op — input 已由 runtimeSession 内部消费
        },
      }
    }
    if (args.agentId && args.firstPromptContext) {
      return consumeEvents({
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
    }
    // 兜底：空流（不应出现在生产路径，仅防御性）
    return {
      [Symbol.asyncIterator]: async function* () {
        yield undefined as unknown as SDKUserMessage
      },
    }
  }

  /** 构建 createBufferSink 所需的 cleanup 对象 */
  private makeSinkCleanup() {
    return {
      entries: this.entries,
      buffers: this.buffers,
      clearIdleTimer: (sessionId: string) => this.idleTimers.cancel(sessionId),
      onSessionDead: this.onSessionDead,
      onStatusChange: this.onStatusChange,
    }
  }

  private scheduleIdleCheck(sessionId: string): void {
    this.idleTimers.schedule(sessionId, () => {
      const entry = this.entries.get(sessionId)
      if (!entry) return
      if (entry.status === 'closing') return
      void this.close(sessionId).catch(() => {
        /* best-effort close */
      })
    })
  }

  private requireEntry(sessionId: string): SessionEntry {
    const entry = this.entries.get(sessionId)
    if (!entry) {
      throw new RpcError('SessionNotFound', `Session not found: ${sessionId}`)
    }
    return entry
  }
}
