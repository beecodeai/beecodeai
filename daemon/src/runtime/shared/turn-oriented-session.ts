/**
 * TurnOrientedSession — 为离散 turn 型 Runtime 族提供的共享基类。
 *
 * 适用：Codex、KimiCode、OpenCode
 * 特征：SDK 是离散 API 调用（一次 API 一个 turn），需要显式状态机管理起 turn 与 steer。
 *
 * 子类只需实现 4 个原语：
 * - launchTurn(text)
 * - steer(text)
 * - doInterrupt()
 * - doClose()
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RawContentType } from '../../session/message-store/types'
import type {
  InterruptOptions,
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeInput,
  RuntimeOutput,
} from '../interface'
import { toSDKMessage } from '../types'
import { CONTENT_FILTER_CONTINUATION_PROMPT, ContentFilterRecovery } from './content-filter'
import { inputConsumedOutput, turnStartedOutput } from './turn-started'

type SessionStatus = 'idle' | 'turn-running' | 'closing' | 'dead'

interface QueueEntry {
  output: RuntimeOutput
}

export abstract class TurnOrientedSession implements IRuntimeSession {
  abstract readonly sessionId: number
  abstract readonly runtimeSessionId: string

  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<RuntimeOutput>) => void) | null = null
  private queueClosed = false

  protected status: SessionStatus = 'idle'
  private _closing = false

  /** 每 turn 一次的内容拦截恢复状态（MiMo/OpenCode 使用）。 */
  protected readonly contentFilterRecovery = new ContentFilterRecovery()

  /** doClose 的 once 守卫：保证恰好执行一次 */
  private nativeClosePromise: Promise<void> | null = null
  /** markDead 时设置的死亡原因；messages() drain 后若存在则 throw */
  protected deathError: unknown | null = null

  // ── 子类必须实现的 4 个原语 ──────────────────────────────────

  protected abstract launchTurn(text: string): Promise<void>
  protected abstract steer(text: string): Promise<boolean>
  // biome-ignore lint/suspicious/noConfusingVoidType: 子类可以返回 void（无结果），void 在联合类型里是刻意的
  protected abstract doInterrupt(options?: InterruptOptions): Promise<InterruptOutcome | void>
  protected abstract doClose(): Promise<void>

  /** Override only when close cleanup failures must abort the enclosing lifecycle. */
  protected propagateCloseErrors(): boolean {
    return false
  }

  // ── prompt() 实现（共享）─────────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._closing || this.status === 'dead') {
      const reason: 'session-closing' | 'session-dead' =
        this.status === 'dead' ? 'session-dead' : 'session-closing'
      return { disposition: 'dropped', reason }
    }

    if (this.status === 'turn-running') {
      try {
        const ok = await this.steer(input.text)
        if (ok) {
          // 注入当前 turn：只产消费回执，不产生新 turn。
          this.pushOutput(inputConsumedOutput(input.inputId))
          return { disposition: 'accepted' }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.markDead(message)
        return { disposition: 'failed', reason: message }
      }
    }

    try {
      // 新建 turn：配额重置先于 launchTurn；steer 分支不经过这里，插话不会清零配额。
      this.contentFilterRecovery.resetTurn()
      this.status = 'turn-running'
      await this.launchTurn(input.text)
      // 真正开始一个 turn：框架据此分配 turnId 落 durable 事实。
      this.pushOutput(turnStartedOutput())
      this.pushOutput(inputConsumedOutput(input.inputId))
      return { disposition: 'accepted' }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.markDead(message)
      return { disposition: 'failed', reason: message }
    }
  }

  // ── output 推送 ──────────────────────────────────────────────

  /** 推送 RuntimeOutput 到持久队列 */
  protected pushOutput(output: RuntimeOutput): void {
    if (this.queueClosed) return
    if (this.pullWaiter) {
      const w = this.pullWaiter
      this.pullWaiter = null
      w({ value: output, done: false })
    } else {
      this.outQueue.push({ output })
    }
  }

  /**
   * 便捷方法：将单条 SDKMessage 包装为 RuntimeOutput 后推送。
   * raw 使用 SDKMessage 自身（Claude 风格）。子类覆盖此方法前应逐步迁移到 pushOutput(RuntimeOutput)。
   */
  protected pushSdkMessage(
    msg: SDKMessage,
    raw?: unknown,
    rawContentType: RawContentType = 'sdk_message',
  ): void {
    this.pushOutput({ raw: raw ?? msg, normalized: [msg], rawContentType })
  }

  /** 标记当前 turn 已结束 → 状态归 idle */
  protected markTurnEnded(): void {
    if (this.status === 'turn-running') {
      this.status = 'idle'
    }
  }

  /**
   * 首次内容拦截：推一条 system/info 通知（不是 assistant 气泡），文案含实际发送的
   * 续跑提示词原文——插值同一个 CONTENT_FILTER_CONTINUATION_PROMPT，避免漂移。
   * 用「正在」而非「已发送」：这条在 sendPrompt 之前推。
   */
  protected pushContentFilterNotice(raw: unknown): void {
    this.pushOutput({
      raw,
      normalized: [
        toSDKMessage({
          type: 'system',
          subtype: 'notification',
          data: {
            message: `本轮被模型内容安全策略拦截，正在自动继续。\n续跑提示：${CONTENT_FILTER_CONTINUATION_PROMPT}`,
            key: 'content_filter_continue',
          },
        }),
      ],
      rawContentType: 'durable_event',
    })
  }

  /**
   * 已继续过又被拦：推中文 turn-error（原始错误原样附后，不掩盖）并结束本轮。
   * 硬约束：必须是 result(status:'error')，worker 才会记 TurnEnded(turn-error)；
   * 不得用 success notice，否则会记成 completed。
   */
  protected pushContentFilterExhausted(raw: unknown, rawError: string): void {
    this.pushOutput({
      raw,
      normalized: [
        toSDKMessage({
          type: 'result',
          status: 'error',
          text: `本轮被模型内容安全策略拦截，自动继续后仍被拦截；会话保持可用，请稍后重试或更换模型。\n原始错误：${rawError}`,
        }),
      ],
      rawContentType: 'durable_event',
    })
    this.markTurnEnded()
  }

  /** 标记 session 死亡 → 关闭输出流 + 触发 doClose */
  protected markDead(error?: unknown): void {
    if (this.status === 'dead' && this.deathError !== null) return // 幂等
    this.status = 'dead'
    this.deathError = error ?? new Error('Runtime session died')
    this.closeQueue()
    // deferred 避免事件回调内重入 doClose（markDead 常在 turn/completed 回调内被调）
    queueMicrotask(() => {
      void this.closeNativeOnce().catch((error) => {
        console.error(`[turn-oriented-session] native close failed for ${this.sessionId}:`, error)
      })
    })
  }

  // ─── messages() 实现（共享）───────────────────────────────────

  async *messages(): AsyncGenerator<RuntimeOutput> {
    try {
      while (true) {
        if (this.outQueue.length > 0) {
          yield this.outQueue.shift()!.output
          continue
        }
        if (this.queueClosed) {
          // drain 完成：若因 markDead 关闭，抛出 deathError 让上层感知
          if (this.deathError !== null) throw this.deathError
          return
        }

        const result = await new Promise<IteratorResult<RuntimeOutput>>((r) => {
          this.pullWaiter = r
        })
        if (result.done) {
          // queue 被 close：同上检查 deathError
          if (this.deathError !== null) throw this.deathError
          return
        }
        yield result.value
      }
    } finally {
      // cleanup —— 子类 doClose() 在 close() 中调用
    }
  }

  // ─── interrupt / close（共享）─────────────────────────────────

  async interrupt(options?: InterruptOptions): Promise<InterruptOutcome> {
    if (this.status !== 'turn-running') return { settled: true }
    const outcome = await this.doInterrupt(options)
    return outcome ?? { settled: true }
  }

  async close(): Promise<void> {
    if (this._closing) {
      // 并发 close：等待 cleanup 完成
      if (this.nativeClosePromise) await this.nativeClosePromise
      return
    }
    this._closing = true
    if (this.status !== 'dead') this.status = 'closing'
    try {
      await this.closeNativeOnce()
    } finally {
      this.status = 'dead'
      this.closeQueue()
    }
  }

  // ─── 内部 ────────────────────────────────────────────────────

  /** promise-once 保证 doClose 恰好执行一次，无论经由 markDead 还是 close */
  private closeNativeOnce(): Promise<void> {
    if (!this.nativeClosePromise) {
      this.nativeClosePromise = this.doClose().catch((error) => {
        if (this.propagateCloseErrors()) throw error
        console.error(`[turn-oriented-session] native close failed for ${this.sessionId}:`, error)
      })
    }
    return this.nativeClosePromise
  }

  private closeQueue(): void {
    this.queueClosed = true
    this.pullWaiter?.({ value: undefined as never, done: true })
    this.pullWaiter = null
  }
}
