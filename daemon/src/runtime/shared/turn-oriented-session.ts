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
import type { IRuntimeSession, PromptResult, RuntimeInput, RuntimeOutput } from '../interface'

type SessionStatus = 'idle' | 'turn-running' | 'closing' | 'dead'

interface QueueEntry {
  output: RuntimeOutput
}

export abstract class TurnOrientedSession implements IRuntimeSession {
  abstract readonly sessionId: string

  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<RuntimeOutput>) => void) | null = null
  private queueClosed = false

  protected status: SessionStatus = 'idle'
  private _closing = false

  // ── 子类必须实现的 4 个原语 ──────────────────────────────────

  protected abstract launchTurn(text: string): Promise<void>
  protected abstract steer(text: string): Promise<boolean>
  protected abstract doInterrupt(): Promise<void>
  protected abstract doClose(): Promise<void>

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
        if (ok) return { disposition: 'steered-turn' }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.status = 'dead'
        this.closeQueue()
        return { disposition: 'failed', reason: message }
      }
    }

    try {
      this.status = 'turn-running'
      await this.launchTurn(input.text)
      return { disposition: 'started-turn' }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.status = 'dead'
      this.closeQueue()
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
  protected pushSdkMessage(msg: SDKMessage, raw?: unknown): void {
    this.pushOutput({ raw: raw ?? msg, normalized: [msg] })
  }

  /** 标记当前 turn 已结束 → 状态归 idle */
  protected markTurnEnded(): void {
    if (this.status === 'turn-running') {
      this.status = 'idle'
    }
  }

  /** 标记 session 死亡 → 关闭输出流 */
  protected markDead(): void {
    this.status = 'dead'
    this.closeQueue()
  }

  // ─── messages() 实现（共享）───────────────────────────────────

  async *messages(): AsyncGenerator<RuntimeOutput> {
    try {
      while (true) {
        if (this.outQueue.length > 0) {
          yield this.outQueue.shift()!.output
          continue
        }
        if (this.queueClosed) return

        const result = await new Promise<IteratorResult<RuntimeOutput>>((r) => {
          this.pullWaiter = r
        })
        if (result.done) return
        yield result.value
      }
    } finally {
      // cleanup —— 子类 doClose() 在 close() 中调用
    }
  }

  // ─── interrupt / close（共享）─────────────────────────────────

  async interrupt(): Promise<void> {
    if (this.status !== 'turn-running') return
    await this.doInterrupt()
  }

  async close(): Promise<void> {
    if (this._closing || this.status === 'dead') return
    this._closing = true
    this.status = 'closing'
    try {
      await this.doClose()
    } catch {
      // best-effort
    }
    this.status = 'dead'
    this.closeQueue()
  }

  // ─── 内部 ────────────────────────────────────────────────────

  private closeQueue(): void {
    this.queueClosed = true
    this.pullWaiter?.({ value: undefined as never, done: true })
    this.pullWaiter = null
  }
}
