/**
 * PiRuntimeSession — IRuntimeSession 的 Pi RPC 子进程实现
 *
 * 通过 PiChildProcess（daemon 自己 spawn）与 Pi CLI 子进程通信（JSONL on stdin/stdout）。
 * 使用事件队列模式：child.onEvent() → converter → RuntimeOutput → pushQueue
 * messages() 从队列拉取。
 *
 * 状态机：idle → turn-running → idle（turn 结束）或 closing → dead
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession, PromptResult, RuntimeInput, RuntimeOutput } from '../interface'
import { toSDKMessage } from '../types'
import { type PiEvent, type PiModelInfo, piEventToRuntimeMessages } from './converter'
import type { ImageGuardExtension, ReplyReminderState } from './hooks'
import { checkReplyReminder, cleanupImageGuardExtension, resetReplyReminderState } from './hooks'

// ─── PiChildProcess 精简类型 ────────────────────────────────────────

interface PiChildProcess {
  pid: number
  readyPromise: Promise<void>
  send(command: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  sendFireAndForget(command: Record<string, unknown>): void
  onEvent(listener: (event: unknown) => void): () => void
  onExit(listener: (code: number | null, signal: string | null) => void): void
  stop(): Promise<void>
}

// ─── 队列条目 ──────────────────────────────────────────────────────

interface QueueEntry {
  output: RuntimeOutput
}

// ─── PiRuntimeSession ──────────────────────────────────────────────

export class PiRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  readonly pid: number
  private readonly child: PiChildProcess
  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<RuntimeOutput>) => void) | null = null
  private queueClosed = false
  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _closing = false
  private unsubscribe: (() => void) | null = null
  private deathError: unknown | null = null

  private readonly modelInfo: PiModelInfo | undefined
  private readonly taskId: string
  private readonly agentId: string
  private readonly reminderState: ReplyReminderState
  private readonly imageGuard: ImageGuardExtension | undefined

  constructor(
    sessionId: string,
    child: PiChildProcess,
    pid: number,
    modelInfo?: PiModelInfo,
    hookOpts?: {
      taskId?: string
      agentId?: string
      reminderState?: ReplyReminderState
      imageGuard?: ImageGuardExtension
    },
  ) {
    this.sessionId = sessionId
    this.child = child
    this.pid = pid
    this.modelInfo = modelInfo
    this.taskId = hookOpts?.taskId ?? ''
    this.agentId = hookOpts?.agentId ?? ''
    this.reminderState = hookOpts?.reminderState ?? { reminderSent: false }
    this.imageGuard = hookOpts?.imageGuard

    this.unsubscribe = this.child.onEvent((event: unknown) => {
      this.handlePiEvent(event as PiEvent)
    })
  }

  // ─── IRuntimeSession: prompt() ──────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._closing || this._status === 'dead') {
      const reason: 'session-closing' | 'session-dead' =
        this._status === 'dead' ? 'session-dead' : 'session-closing'
      return { disposition: 'dropped', reason }
    }

    const wasIdle = this._status === 'idle'

    try {
      if (wasIdle) {
        // 空闲 → 起新 turn：重置 per-turn 状态，发 prompt 命令
        resetReplyReminderState(this.reminderState)
        this._status = 'turn-running'
        await this.child.send({ type: 'prompt', message: input.text })
        return { disposition: 'started-turn' }
      }
      // turn-running → steer（Pi 的 prompt 和 steer 是不同的命令）
      await this.child.send({ type: 'steer', message: input.text })
      return { disposition: 'steered-turn' }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.markDead(message)
      return { disposition: 'failed', reason: message }
    }
  }

  // ─── IRuntimeSession: messages() ────────────────────────────────

  async *messages(): AsyncGenerator<RuntimeOutput> {
    try {
      while (true) {
        if (this.outQueue.length > 0) {
          yield this.outQueue.shift()!.output
          continue
        }
        if (this.queueClosed) {
          if (this.deathError !== null) throw this.deathError
          return
        }

        const result = await new Promise<IteratorResult<RuntimeOutput>>((r) => {
          this.pullWaiter = r
        })
        if (result.done) {
          if (this.deathError !== null) throw this.deathError
          return
        }
        yield result.value
      }
    } finally {
      // cleanup: 消费者 break 或 throw 后清理资源
      this.unsubscribe?.()
      this.unsubscribe = null
      this.outQueue.length = 0
      this.closeQueue()
      try {
        await this.child.stop()
      } catch {
        /* best-effort */
      }
    }
  }

  // ─── IRuntimeSession: interrupt() ───────────────────────────────

  async interrupt(): Promise<void> {
    try {
      // abort 可能不回 response（Pi 只发 agent_end 事件），用 fire-and-forget
      this.child.sendFireAndForget({ type: 'abort' })
    } catch {
      // best-effort
    }
  }

  // ─── IRuntimeSession: close() ────────────────────────────────────

  async close(): Promise<void> {
    if (this._closing) return
    this._closing = true
    if (this._status !== 'dead') this._status = 'closing'

    try {
      this.unsubscribe?.()
      this.unsubscribe = null
      await this.child.stop()
    } catch {
      // best-effort
    }

    this._status = 'dead'
    this.closeQueue()
    // 清理 extension 临时文件
    if (this.imageGuard) cleanupImageGuardExtension(this.imageGuard)
    console.log(`[pi:session] closed sessionId=${this.sessionId}, pid=${this.pid}`)
  }

  // ─── 内部：事件处理 ─────────────────────────────────────────────

  private handlePiEvent(event: PiEvent): void {
    try {
      const messages = piEventToRuntimeMessages(event, this.modelInfo)

      // 跟踪状态
      switch (event.type) {
        case 'turn_end':
          if (this._status === 'turn-running') {
            this._status = 'idle'
          }
          break
        case 'agent_settled':
          // agent_settled = 无事可做 → session 结束
          if (this._status === 'turn-running') {
            this._status = 'idle'
          }
          // reply-reminder: 检查是否有待回复评论
          this.checkAndInjectReminder()
          break
      }

      if (messages.length === 0) return

      const normalized: SDKMessage[] = messages.map((m) => toSDKMessage(m))
      this.pushOutput({ raw: event, normalized })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[pi:session ${this.sessionId}] event handling error:`, message)
    }
  }

  // ─── 内部: reply-reminder ──────────────────────────────────────

  private checkAndInjectReminder(): void {
    if (!this.taskId || !this.agentId) return
    if (this.reminderState.reminderSent) return

    const reminder = checkReplyReminder(this.taskId, this.agentId)
    if (!reminder) return

    // agent_settled 时 status 已置 idle → 用 prompt 起新 turn（不用 steer）
    // steer 语义是「注入活跃 turn」，idle 时可能被 Pi 忽略
    this.child
      .send({ type: 'prompt', message: reminder })
      .then(() => {
        // send 成功后再标记（R3: 失败不清零，下次 agent_settled 重试）
        this.reminderState.reminderSent = true
        console.log(`[pi:session ${this.sessionId}] reply-reminder injected`)
      })
      .catch((err: Error) => {
        console.error(`[pi:session ${this.sessionId}] reply-reminder inject failed:`, err.message)
        // reminderSent 不置 true → 下次 agent_settled 重试
      })
  }

  // ─── 内部：输出队列 ─────────────────────────────────────────────

  private pushOutput(output: RuntimeOutput): void {
    if (this.queueClosed) return
    if (this.pullWaiter) {
      const w = this.pullWaiter
      this.pullWaiter = null
      w({ value: output, done: false })
    } else {
      this.outQueue.push({ output })
    }
  }

  private closeQueue(): void {
    this.queueClosed = true
    this.pullWaiter?.({ value: undefined as never, done: true })
    this.pullWaiter = null
  }

  private markDead(error?: unknown): void {
    if (this._status === 'dead') return
    this._status = 'dead'
    this.deathError = error ?? new Error('Pi runtime session died')
    this.closeQueue()
    queueMicrotask(() => {
      this.unsubscribe?.()
      this.unsubscribe = null
      try {
        this.child.stop()
      } catch {
        /* best-effort */
      }
      console.error(`[pi:session ${this.sessionId}] marked dead: ${this.deathError}`)
    })
  }
}
