/**
 * CodeBuddyRuntimeSession — IRuntimeSession 的 CodeBuddy V1 Query API 实现
 *
 * 关键事实：CodeBuddy 的 V1 `query()` 是「单轮」的——CLI 每轮产出一条
 * `result` 消息，SDK 的 createIterator 在首个 `result` 处无条件 break
 * （lib/query.js）。这与 Claude SDK 的 V1 `query()`（跨轮持续产出）不同构。
 * 因此本类基于 TurnOrientedSession：每个 turn 用一次独立的 V1 `query()`，
 * 后续轮通过 `options.resume` 复用同一 session（prompt 传本轮首条文本 →
 * hasPrompt=true → CLI 不重放历史）。忙时到达的输入在当前 query 清理后
 * 立即用同一 session resume；CodeBuddy V1 的 streamInput 可接收但不保证处理竞态末尾的输入。
 *
 * 对比 ClaudeRuntimeSession（单持久 query + prompt=inbox）：
 * - 相同点：忙时输入均作为当前 logical turn 的一部分处理。
 * - 不同点：CodeBuddy 每轮新建 query（新 CLI 进程），故 system/init 每轮
 *   都会产出，需要 dedup；Worker 根进程已在 session cgroup 内，CLI 与工具
 *   后代在创建时自然继承该 scope，无需读取私有 PID 或逐轮 attach。
 */

import type { Message, Options, Query } from '@tencent-ai/agent-sdk'
import { query as sdkQuery } from '@tencent-ai/agent-sdk'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import { convertCodeBuddyMessage } from './converter'

/** CodeBuddyRuntimeSession 初始化参数 */
export interface CodeBuddySessionInit {
  /** daemon 预生成的 session ID（持久化用） */
  sessionId: number
  /** 每轮 query 共享的基础 Options（不含 sessionId/resume，由本类按轮填充） */
  baseOptions: Options
  /**
   * 复用/恢复的 CodeBuddy 服务端 session ID（持久化到 runtimeSessionId）。
   * 恢复场景 = runtimeSessionId；新建场景 = sessionId。
   */
  codebuddySessionId: string
  /** 首轮模式：resume（恢复已有 session）/ new（新建） */
  initialMode: 'resume' | 'new'
}

type TurnMode = 'new' | 'resume'

export class CodeBuddyRuntimeSession extends TurnOrientedSession {
  readonly sessionId: number
  get runtimeSessionId(): string {
    return this.codebuddySessionId
  }
  /** CodeBuddy 服务端 session ID，由 Worker startupResult 同步交给 Daemon 持久化。 */
  codebuddySessionId: string
  private readonly baseOptions: Options

  private currentMode: TurnMode
  private resumeId: string

  private activeQuery: Query | null = null
  private pendingInputs: string[] = []
  private interruptedQuery: Query | null = null
  private activeQueryInterrupted = false
  private initYielded = false

  constructor(init: CodeBuddySessionInit) {
    super()
    this.sessionId = init.sessionId
    this.baseOptions = init.baseOptions
    this.codebuddySessionId = init.codebuddySessionId
    this.currentMode = init.initialMode
    this.resumeId = init.codebuddySessionId
  }

  // ─── 原语 1: launchTurn（起一个新轮）─────────────────────────────

  protected async launchTurn(text: string): Promise<void> {
    const query = this.createQuery(text)
    this.activeQuery = query
    this.activeQueryInterrupted = false

    await query.connect()

    // Worker startup 已完成 resume preflight；每轮沿同一真实 ID resume。
    const activeId = this.resumeId
    this.resumeId = activeId
    this.codebuddySessionId = activeId
    this.currentMode = 'resume'

    void this.drainQuery(query)
  }

  /** 按当前模式构造一轮 query：首条文本作为 prompt（hasPrompt=true → 不重放历史） */
  private createQuery(text: string): Query {
    const options: Options = { ...this.baseOptions }
    if (this.currentMode === 'resume') {
      delete (options as Record<string, unknown>).sessionId
      options.resume = this.resumeId
    } else {
      delete (options as Record<string, unknown>).resume
      options.sessionId = this.codebuddySessionId
    }
    return sdkQuery({ prompt: text, options })
  }

  // ─── 原语 2: steer（忙时输入串行续入当前 logical turn）──────────

  protected async steer(text: string): Promise<boolean> {
    if (!this.activeQuery) return false
    this.pendingInputs.push(text)
    return true
  }

  // ─── 原语 3: doInterrupt ─────────────────────────────────────────

  protected async doInterrupt(): Promise<void> {
    const query = this.activeQuery
    if (!query || this.interruptedQuery === query) return
    this.interruptedQuery = query
    this.activeQueryInterrupted = true
    this.pendingInputs = []
    // 用户中断一经本地接受就由 iterator 的 terminal 负责 durable 收口，不能再把
    // 控制请求 ACK 当作前置条件。真实 CLI 在 startup/cancel 窗口可能结束 run 却不
    // 回复 SDK control request；await 会让 Worker /interrupt 卡到外层 5s 超时，
    // 即使 iterator 已经可以产出 startup-cancel 终态。
    void query.interrupt().catch(() => {
      // SDK 端 interrupt 抛错时忽略；iterator/cleanup 仍决定最终收口。
    })
    // Query.interrupt() 只发送 control request，不会关闭 transport。真实 CLI 在
    // startup/cancel 窗口可能既不回复 ACK，也不结束输出流；此时 Worker 会一直等
    // canonical terminal，最终把一次已接受的中断报成 OutcomeUnknown。关闭 transport
    // 会停止本轮 CLI 并让 SDK iterator 进入 finally；session lock 仍由 SDK cleanup
    // 在 finally 中释放，drainQuery 也只会在该 cleanup 完成后发布 aborted。
    await this.closeInterruptedTransport(query)
  }

  protected override propagateCloseErrors(): boolean {
    return true
  }

  // ─── 原语 4: doClose ────────────────────────────────────────────

  protected async doClose(): Promise<void> {
    this.pendingInputs = []
    // 真正关闭 active query（return + 私有 cleanup 释放 lock / 关闭 transport）。
    // 关闭失败必须返回给 Worker /api/worker/close，不能把 session lock 泄漏伪装成成功关闭。
    await this.closeQuery(this.activeQuery)
  }

  // ─── 输出消费循环 ───────────────────────────────────────────────

  private async drainQuery(query: Query): Promise<void> {
    // CodeBuddy CLI 在流式输出过程中会增量重发同一 assistant message
    //（message.id 不变，content 逐步补全）。去重：同一 turn 内同 id 只保留最后一次。
    let pendingAssistant: Message | null = null
    let pendingResult: Message | null = null
    const emitNormalized = (message: Message): void => {
      const sdk = convertCodeBuddyMessage(message)
      if (sdk) {
        this.pushOutput({
          raw: message,
          normalized: [sdk],
          rawContentType: 'sdk_message',
        })
      } else {
        this.pushOutput({
          raw: message,
          normalized: [],
          rawContentType: 'durable_event',
        })
      }
    }
    const flushPendingAssistant = (): void => {
      if (!pendingAssistant) return
      emitNormalized(pendingAssistant)
      pendingAssistant = null
    }
    const isInterrupted = (): boolean => this.interruptedQuery === query
    const emitInterrupted = (): void => {
      if (!isInterrupted()) return
      this.pushOutput({
        raw: { type: 'interrupted' },
        normalized: [toSDKMessage({ type: 'interrupted' })],
        rawContentType: 'sdk_message',
      })
      this.interruptedQuery = null
      this.markTurnEnded()
    }
    try {
      for await (const msg of query) {
        const m = msg as {
          type: string
          subtype?: string
          message?: { id?: string }
        }

        // system/init 仅首轮产出 normalized，后续轮 raw-only
        if (m.type === 'system' && m.subtype === 'init') {
          if (this.initYielded) {
            this.pushOutput({
              raw: msg,
              normalized: [],
              rawContentType: 'durable_event',
            })
            continue
          }
          this.initYielded = true
        }

        // assistant message 同 turn 去重：中间版本 raw-only，最后完整版 raw+normalized
        if (m.type === 'assistant') {
          const msgId = m.message?.id
          if (msgId) {
            const pendingId = (
              pendingAssistant as unknown as {
                message?: { id?: string }
              } | null
            )?.message?.id
            if (pendingAssistant && pendingId === msgId) {
              this.pushOutput({
                raw: pendingAssistant,
                normalized: [],
                rawContentType: 'delta_chunk',
              })
            } else {
              flushPendingAssistant()
            }
            pendingAssistant = msg
            continue
          }
        }

        flushPendingAssistant()

        if (m.type === 'result') {
          if (isInterrupted()) {
            this.pushOutput({
              raw: msg,
              normalized: [],
              rawContentType: 'sdk_message',
            })
            continue
          }
          // Query 在 yield result 后才进入 SDK iterator finally，并在其中释放同一
          // native session 的锁。先对外发布 result 会让下一轮立刻 resume，与旧锁
          // 重叠后丢失输入。暂存终态，等 for-await 完整退出（cleanup 已完成）再发布。
          pendingResult = msg
          continue
        }

        if (m.type === 'error' && isInterrupted()) {
          this.pushOutput({
            raw: msg,
            normalized: [],
            rawContentType: 'sdk_message',
          })
          continue
        }

        const sdk = convertCodeBuddyMessage(msg)
        if (sdk) {
          this.pushOutput({
            raw: msg,
            normalized: [sdk],
            rawContentType: 'sdk_message',
          })
        } else {
          // converter 返回 null（task_started/progress/未知消息类型）→ raw-only 保留
          this.pushOutput({
            raw: msg,
            normalized: [],
            rawContentType: 'durable_event',
          })
        }
      }
      flushPendingAssistant()
      if (pendingResult) {
        const nextInput = this.pendingInputs.shift()
        if (nextInput !== undefined && !isInterrupted()) {
          this.pushOutput({
            raw: pendingResult,
            normalized: [],
            rawContentType: 'durable_event',
          })
          await this.launchTurn(nextInput)
          return
        }
        if (isInterrupted()) {
          this.pushOutput({
            raw: pendingResult,
            normalized: [],
            rawContentType: 'sdk_message',
          })
          emitInterrupted()
        } else {
          emitNormalized(pendingResult)
          this.markTurnEnded()
        }
      } else {
        emitInterrupted()
      }
    } catch (err) {
      flushPendingAssistant()
      if (isInterrupted()) {
        // 用户 interrupt 触发 CLI 产出 error result（SDK 抛 ExecutionError，不 yield 该 result）
        // → 原始异常仅作诊断，随后产出 interrupted 并回到可用状态，而非把 session 打死。
        this.pushOutput({
          raw: err,
          normalized: [],
          rawContentType: 'error',
        })
        emitInterrupted()
      } else {
        const errMsg = err instanceof Error ? err.message : String(err)
        this.pushOutput({
          raw: { status: 'error', text: errMsg },
          normalized: [toSDKMessage({ type: 'result', status: 'error', text: errMsg })],
          rawContentType: 'error',
        })
        this.markDead(errMsg)
      }
    } finally {
      if (this.activeQuery === query) this.activeQuery = null
    }
  }

  // ─── 辅助 ───────────────────────────────────────────────────────

  /**
   * 真正关闭一个 CodeBuddy V1 Query / CLI 子进程。
   *
   * 关键事实（来自 `@tencent-ai/agent-sdk/lib/query.js`）：
   * - `query.return()` 仅调用 `interrupt()`，**不会** close transport / 释放 session lock。
   * - 真正释放 lock + 关闭 transport 的私有 `cleanup()` 只会在 `createIterator()` 的
   *   `finally` 中触发。**若迭代未自然走到 finally**（resume 失败 fallback、attach
   *   失败、PID 缺失、session.close 或迭代异常），`query.return()` 不足以
   *   释放资源 → CLI 子进程与 session lock 泄漏。
   *
   * 因此这里：先 `return()`（best-effort 优雅中断），再调用私有 `cleanup()`（释放
   * lock + 关闭 transport）；SDK 无 cleanup 时退化为直接 `transport.close()`。
   */
  private async closeQuery(query: Query | null): Promise<void> {
    if (!query) return
    const q = query as unknown as {
      return?: () => Promise<unknown>
      cleanup?: () => void | Promise<void>
      transport?: { close?: () => void | Promise<void> }
    }
    const errors: unknown[] = []
    // 1) 优雅中断
    if (!this.activeQueryInterrupted) {
      try {
        await q.return?.()
      } catch (error) {
        errors.push(error)
      }
    }
    // 2) 真正释放资源：优先私有 cleanup()（同时释放 session lock + 关闭 transport）
    try {
      if (typeof q.cleanup === 'function') {
        await q.cleanup()
      } else {
        await q.transport?.close?.()
      }
    } catch (error) {
      errors.push(error)
      // 兜底：cleanup 抛错时仍尝试直接关闭 transport
      try {
        await q.transport?.close?.()
      } catch (transportError) {
        errors.push(transportError)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'CodeBuddy Query cleanup failed')
  }

  /**
   * 中断当前 turn 时只主动关闭 transport，不直接调用 Query.cleanup()。
   * transport close 让 iterator 退出；iterator 自己的 finally 再调用 cleanup()，从而
   * 保持“释放 native session lock 后才发布 terminal”的既有顺序。
   */
  private async closeInterruptedTransport(query: Query): Promise<void> {
    const q = query as unknown as {
      cleanup?: () => void | Promise<void>
      transport?: { close?: () => void | Promise<void> }
    }
    if (typeof q.transport?.close === 'function') {
      await q.transport.close()
      return
    }
    await q.cleanup?.()
  }
}
