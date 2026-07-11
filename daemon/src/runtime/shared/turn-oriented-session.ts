/**
 * TurnOrientedSession — 为离散 turn 型 Runtime 族提供的共享基类。
 *
 * 适用：Codex、KimiCode、OpenCode
 * 特征：SDK 是离散 API 调用（一次 API 一个 turn），需要显式状态机管理起 turn 与 steer。
 *
 * 基类提供：
 * - prompt() 分发: idle → launchTurn / running → steer / 竞态兜底
 * - 持久 outQueue + messages() 实现（跨 turn）
 * - 状态机: idle / turn-running / closing / dead
 * - pushOutput() / markTurnEnded() / markDead() 钩子
 *
 * 子类只需实现 4 个原语：
 * - launchTurn(text): 启动 turn（await start 握手 + 拿到可 steer 的 turnId → 立即返回）
 * - steer(text): 注入活跃 turn（返回 false = turn 已结束，基类兜底 launchTurn）
 * - doInterrupt(): 中止当前 turn
 * - doClose(): 释放资源
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'

type SessionStatus = 'idle' | 'turn-running' | 'closing' | 'dead'

/** 基类内部的输出队列元素 */
interface QueueEntry {
  message: SDKMessage
}

export abstract class TurnOrientedSession implements IRuntimeSession {
  abstract readonly sessionId: string

  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<SDKMessage>) => void) | null = null
  private queueClosed = false

  protected status: SessionStatus = 'idle'
  private _closing = false

  // ── 子类必须实现的 4 个原语 ──────────────────────────────────

  /**
   * 启动一个新 turn。
   *
   * 契约：必须 await 到 start 握手完成 + 拿到可 steer 的 turnId，然后立即返回。
   * 绝不 await turn 完成。turn 完成通过 markTurnEnded() / markDead() 从输出侧异步通知。
   */
  protected abstract launchTurn(text: string): Promise<void>

  /**
   * 注入一条消息到当前活跃 turn。
   *
   * @returns true = 注入成功; false = 无活跃 turn（竞态：turn 刚好结束）
   * 返回 false 时基类 fallback launchTurn。
   */
  protected abstract steer(text: string): Promise<boolean>

  /** 中止当前活跃 turn */
  protected abstract doInterrupt(): Promise<void>

  /** 释放 Runtime 资源 */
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
        // false = 无活跃 turn（竞态）→ fall through 起新 turn
      } catch (err) {
        // Native steer 失败（网络/传输错误等）→ session dead
        const message = err instanceof Error ? err.message : String(err)
        this.status = 'dead'
        this.closeQueue()
        return { disposition: 'failed', reason: message }
      }
    }

    // idle 或 steer 竞态失败兜底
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

  /** 推送一条输出消息到持久队列 */
  protected pushOutput(message: SDKMessage): void {
    if (this.queueClosed) return
    if (this.pullWaiter) {
      const w = this.pullWaiter
      this.pullWaiter = null
      w({ value: message, done: false })
    } else {
      this.outQueue.push({ message })
    }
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

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      while (true) {
        if (this.outQueue.length > 0) {
          yield this.outQueue.shift()!.message
          continue
        }
        if (this.queueClosed) return

        const result = await new Promise<IteratorResult<SDKMessage>>((r) => {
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
