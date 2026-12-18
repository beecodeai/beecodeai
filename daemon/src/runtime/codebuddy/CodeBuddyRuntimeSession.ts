/**
 * CodeBuddyRuntimeSession — CodeBuddy continuous Session API adapter.
 *
 * The V1 query API starts a new CLI for every turn and resumes from the on-disk
 * transcript. CodeBuddy intentionally filters cancelled/incomplete turns while
 * rebuilding that history, so a continuation cannot see the user input that was
 * interrupted. The continuous Session API keeps the same native session and CLI
 * alive across turns; CodeBuddy then preserves the interrupted input in its live
 * conversation while still stopping the active tool process.
 */

import type { Message, Options, Session } from '@tencent-ai/agent-sdk'
import {
  unstable_v2_createSession as createSdkSession,
  unstable_v2_resumeSession as resumeSdkSession,
} from '@tencent-ai/agent-sdk'
import type { InterruptOptions, InterruptOutcome, RuntimeContextUsageResult } from '../interface'
import { mergeAssistantMessage } from '../shared/assistant-message-merge'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import { RuntimeInterruptFailedError } from '../worker/worker-protocol'
import { convertCodeBuddyMessage } from './converter'

/**
 * 请求中断后 agent run 一直不就绪的失败界（ms）。
 *
 * 观测就绪约 6.6s。到点即判卡死：抛 RuntimeInterruptFailedError 由 Worker 以
 * 失败终态收口，而不是像旧实现那样到点仍发一个会被拒绝的中断、让 turn 静默悬挂。
 */
export const CODEBUDDY_INTERRUPT_READY_TIMEOUT_MS = 120_000

/** await ready 与超时二选一：ready 得 true，超时得 false（超时/就绪都清理定时器）。 */
function raceWithTimeout(ready: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    ready.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export interface CodeBuddySessionInit {
  sessionId: number
  baseOptions: Options
  codebuddySessionId: string
  initialMode: 'resume' | 'new'
  /** 本会话声明的上下文窗口。 */
  contextWindow?: number
  /** daemon 解析后的压缩阈值。 */
  contextCompactionPercent?: number | null
  /** Test-only override for the bounded agent-run readiness wait. */
  interruptReadyTimeoutMs?: number
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export class CodeBuddyRuntimeSession extends TurnOrientedSession {
  readonly sessionId: number
  readonly codebuddySessionId: string
  private readonly nativeSession: Session
  private readonly interruptReadyTimeoutMs: number

  private pendingInputs: string[] = []
  private activeTurn = 0
  private interruptedTurn: number | null = null
  private interruptReady: Promise<void> | null = null
  private markInterruptReady: (() => void) | null = null
  private initYielded = false
  private contextWindow: number | undefined
  private readonly contextCompactionPercent: number | null | undefined
  private lastInputTokens: number | null = null

  get runtimeSessionId(): string {
    return this.codebuddySessionId
  }

  constructor(init: CodeBuddySessionInit) {
    super()
    this.sessionId = init.sessionId
    this.codebuddySessionId = init.codebuddySessionId
    this.interruptReadyTimeoutMs =
      init.interruptReadyTimeoutMs ?? CODEBUDDY_INTERRUPT_READY_TIMEOUT_MS
    this.contextWindow = init.contextWindow
    this.contextCompactionPercent = init.contextCompactionPercent

    const options = { ...init.baseOptions }
    delete (options as Record<string, unknown>).resume
    delete (options as Record<string, unknown>).sessionId
    this.nativeSession =
      init.initialMode === 'resume'
        ? resumeSdkSession(init.codebuddySessionId, options)
        : createSdkSession({ ...options, sessionId: init.codebuddySessionId })
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    if (!this.contextWindow || this.lastInputTokens === null) {
      return { status: 'unavailable', reason: 'no_data', message: 'CodeBuddy 尚未上报上下文用量。' }
    }
    const percent = this.contextCompactionPercent
    const maxTokens =
      percent == null
        ? this.contextWindow
        : Math.min(Math.max(Math.floor((this.contextWindow * percent) / 70), 100_000), 1_000_000)
    return {
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: this.lastInputTokens,
        maxTokens,
        rawMaxTokens: this.contextWindow,
        percentage: (this.lastInputTokens / maxTokens) * 100,
        source: 'codebuddy.result.contextUsed',
      },
    }
  }

  async connect(): Promise<void> {
    await this.nativeSession.connect()
  }

  protected async launchTurn(text: string): Promise<void> {
    const turn = ++this.activeTurn
    this.interruptedTurn = null
    this.prepareInterruptBarrier()
    await this.nativeSession.send(text)
    void this.drainTurn(turn)
  }

  protected async steer(text: string): Promise<boolean> {
    if (this.activeTurn === 0) return false
    this.pendingInputs.push(text)
    return true
  }

  // biome-ignore lint/suspicious/noConfusingVoidType: 子类可以返回 void（无结果），void 在联合类型里是刻意的
  protected async doInterrupt(options?: InterruptOptions): Promise<InterruptOutcome | void> {
    const turn = this.activeTurn
    if (turn === 0 || this.interruptedTurn === turn) return
    this.interruptedTurn = turn
    this.pendingInputs = []
    if (options?.forClose) {
      // 关闭路径不等「assistant 内容就绪」这个 barrier：等待窗最坏 120s，而关闭
      // 只有 3s 预算，等下去必然把正常关闭记成 RUNTIME_WORKER_CLOSE_FAILED。
      // 这里放下 barrier 并 best-effort 发一次中断，然后返回 settled=false——turn
      // 的终态由紧随其后的 close()（关掉 CLI 进程）收口。
      this.markInterruptReady?.()
      void this.nativeSession.interrupt().catch(() => {
        // 同 dispatchInterruptWhenReady：SDK 已把中断控制失败当 best-effort
      })
      return { settled: false }
    }
    await this.dispatchInterruptWhenReady(turn)
  }

  private async dispatchInterruptWhenReady(turn: number): Promise<void> {
    // send() only proves that the CLI accepted stdin. CodeBuddy first emits an empty
    // assistant shell while the agent run is still starting; interrupting at that point
    // can be rejected and the SDK intentionally swallows the control error. So wait for
    // actual assistant content or a tool call. The Worker control request is acknowledged
    // before this runs (worker-server fire-and-forget), so this wait no longer needs to
    // fit any RPC budget; if the run never becomes interruptible the request must still
    // terminate, so fail the session instead of leaving the turn silently running.
    const barrier = this.interruptReady
    if (!barrier) return
    const ready = await raceWithTimeout(barrier, this.interruptReadyTimeoutMs)
    if (this.activeTurn !== turn || this.interruptedTurn !== turn) return
    if (!ready) {
      throw new RuntimeInterruptFailedError(
        new Error('CodeBuddy agent run did not become interruptible'),
      )
    }
    // The SDK waits for a control-response ACK after it has already written the
    // interrupt request. That ACK can lag behind the turn's terminal stream
    // events, so awaiting it here can make the Daemon report OutcomeUnknown even
    // though the canonical aborted result and durable turn end are already ready.
    // WorkerSession remains the terminal barrier: it does not acknowledge the
    // user interrupt until drainTurn() publishes the interrupted Runtime result.
    void this.nativeSession.interrupt().catch(() => {
      // The SDK already treats interrupt control failures as best-effort.
    })
  }

  protected override propagateCloseErrors(): boolean {
    return true
  }

  protected async doClose(): Promise<void> {
    this.pendingInputs = []
    this.markInterruptReady?.()
    this.nativeSession.close()
  }

  private prepareInterruptBarrier(): void {
    this.markInterruptReady?.()
    this.interruptReady = new Promise<void>((resolve) => {
      this.markInterruptReady = resolve
    })
  }

  /**
   * 从 result._meta 读取上下文占用，不使用 usage_update/turnUsage/result.usage 的计费 token。
   *
   * CodeBuddy 在 result._meta['codebuddy.ai/contextUsed'] 给出当前上下文占用；
   * 分母沿用会话已有的 contextWindow，缺失时退到 result.modelUsage[].contextWindow。
   * 没有 contextUsed 时保留上一轮值，避免把计费累计值误当上下文占用。
   */
  private applyUsage(message: Message): void {
    if ((message as { type?: unknown }).type !== 'result') return
    const record = message as {
      _meta?: Record<string, unknown> | null
      modelUsage?: Record<string, { contextWindow?: unknown }>
    }
    const contextUsed = positiveNumber(record._meta?.['codebuddy.ai/contextUsed'])
    if (contextUsed !== undefined) this.lastInputTokens = contextUsed
    if (this.contextWindow !== undefined) return
    const modelWindow = Object.values(record.modelUsage ?? {})
      .map((usage) => positiveNumber(usage.contextWindow))
      .find((window) => window !== undefined)
    if (modelWindow !== undefined) this.contextWindow = modelWindow
  }

  private async drainTurn(turn: number): Promise<void> {
    // Same assistant message id may be reused for cumulative snapshots or consecutive
    // content blocks; keep the merged message for display and the last raw message for storage.
    let pendingAssistant: { merged: Message; raw: Message } | null = null
    let pendingResult: Message | null = null
    let terminalError: string | null = null
    const isInterrupted = (): boolean => this.interruptedTurn === turn

    const emitNormalized = (message: Message): void => {
      const normalized = convertCodeBuddyMessage(message)
      this.pushOutput({
        raw: message,
        normalized: normalized ? [normalized] : [],
        rawContentType: normalized ? 'sdk_message' : 'durable_event',
      })
    }
    const flushPendingAssistant = (): void => {
      if (!pendingAssistant) return
      const normalized = convertCodeBuddyMessage(pendingAssistant.merged)
      this.pushOutput({
        raw: pendingAssistant.raw,
        normalized: normalized ? [normalized] : [],
        rawContentType: normalized ? 'sdk_message' : 'durable_event',
      })
      pendingAssistant = null
    }
    const emitInterrupted = (): void => {
      if (!isInterrupted()) return
      this.pushOutput({
        raw: { type: 'interrupted' },
        normalized: [toSDKMessage({ type: 'interrupted' })],
        rawContentType: 'sdk_message',
      })
      this.interruptedTurn = null
      this.finishTurn(turn)
    }

    try {
      for await (const message of this.nativeSession.stream()) {
        this.applyUsage(message)
        const meta = message as {
          type: string
          subtype?: string
          message?: { id?: string }
        }
        if (this.isActionableAssistant(message)) this.markInterruptReady?.()

        if (meta.type === 'system' && meta.subtype === 'init') {
          if (this.initYielded) {
            this.pushOutput({
              raw: message,
              normalized: [],
              rawContentType: 'durable_event',
            })
            continue
          }
          this.initYielded = true
        }

        if (meta.type === 'assistant' && meta.message?.id) {
          if (pendingAssistant) {
            const pendingId = (pendingAssistant.raw as unknown as { message?: { id?: string } })
              .message?.id
            if (pendingId === meta.message.id) {
              this.pushOutput({
                raw: pendingAssistant.raw,
                normalized: [],
                rawContentType: 'delta_chunk',
              })
              pendingAssistant = {
                merged: mergeAssistantMessage(pendingAssistant.merged, message),
                raw: message,
              }
            } else {
              flushPendingAssistant()
              pendingAssistant = { merged: message, raw: message }
            }
          } else {
            pendingAssistant = { merged: message, raw: message }
          }
          continue
        }

        flushPendingAssistant()
        if (meta.type === 'result') {
          if (isInterrupted()) {
            this.pushOutput({ raw: message, normalized: [], rawContentType: 'sdk_message' })
          } else {
            pendingResult = message
          }
          continue
        }
        if (meta.type === 'error' && isInterrupted()) {
          this.pushOutput({ raw: message, normalized: [], rawContentType: 'sdk_message' })
          continue
        }
        emitNormalized(message)
        if (meta.type === 'error') {
          terminalError = String(
            (message as unknown as { error?: unknown }).error ?? 'Unknown error',
          )
        }
      }

      flushPendingAssistant()
      if (isInterrupted()) {
        emitInterrupted()
        return
      }

      if (terminalError) {
        this.activeTurn = 0
        this.markDead(terminalError)
        return
      }

      if (!pendingResult) {
        throw new Error('CodeBuddy turn ended without a result')
      }
      const nextInput = this.pendingInputs.shift()
      if (nextInput !== undefined) {
        this.pushOutput({
          raw: pendingResult,
          normalized: [],
          rawContentType: 'durable_event',
        })
        this.prepareInterruptBarrier()
        await this.nativeSession.send(nextInput)
        void this.drainTurn(turn)
        return
      }

      emitNormalized(pendingResult)
      this.finishTurn(turn)
    } catch (error) {
      flushPendingAssistant()
      if (isInterrupted()) {
        this.pushOutput({ raw: error, normalized: [], rawContentType: 'error' })
        emitInterrupted()
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      this.pushOutput({
        raw: { status: 'error', text: message },
        normalized: [toSDKMessage({ type: 'result', status: 'error', text: message })],
        rawContentType: 'error',
      })
      this.activeTurn = 0
      this.markDead(message)
    }
  }

  private finishTurn(turn: number): void {
    if (this.activeTurn === turn) this.activeTurn = 0
    // 正常结束也要唤醒后台等待者（dispatchInterruptWhenReady），避免悬挂。
    this.markInterruptReady?.()
    this.interruptReady = null
    this.markInterruptReady = null
    this.markTurnEnded()
  }

  private isActionableAssistant(message: Message): boolean {
    const meta = message as unknown as {
      type?: string
      message?: { content?: Array<{ type?: string; text?: unknown }> }
    }
    if (meta.type !== 'assistant' || !Array.isArray(meta.message?.content)) return false
    return meta.message.content.some(
      (block) =>
        block.type === 'tool_use' ||
        (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0),
    )
  }
}
