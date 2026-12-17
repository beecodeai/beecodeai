import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type {
  InterruptOptions,
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeOutput,
} from '../interface'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'
import { type AntigravityAggregatorItem, AntigravityChunkAggregator } from './chunk-aggregator'
import type { AntigravitySessionUpdate } from './converter'
import {
  ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
  ANTIGRAVITY_INTERRUPT_SETTLE_TIMEOUT_MS,
  AntigravityRequestTimeoutError,
  terminateAntigravityProcess,
  withAntigravityTimeout,
} from './process-cleanup'

export interface AntigravitySessionInit {
  sessionId: number
  runtimeSessionId: string
  conn: ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: (update: Record<string, unknown>) => void): void
  initialModel?: string
}

interface PromptRequestState {
  inputId: string
  text: string
  state: 'pending' | 'resolved' | 'rejected'
  inputConsumedEmitted: boolean
  deferred: boolean
}

interface ActiveTurn {
  aggregator: AntigravityChunkAggregator
  requests: PromptRequestState[]
  latest: PromptRequestState | null
  usage: Record<string, number> | undefined
  interruptRequested: boolean
  finalized: boolean
  terminal: Promise<void>
  resolveTerminal(): void
}

interface DeferredInput {
  inputId: string
  text: string
}

class OutputQueue implements AsyncIterable<RuntimeOutput> {
  private items: RuntimeOutput[] = []
  private waiter: ((result: IteratorResult<RuntimeOutput>) => void) | null = null
  private closed = false

  push(item: RuntimeOutput): void {
    if (this.closed) return
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter({ value: undefined as unknown as RuntimeOutput, done: true })
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RuntimeOutput> {
    for (;;) {
      if (this.items.length > 0) {
        yield this.items.shift() as RuntimeOutput
        continue
      }
      if (this.closed) return
      const result = await new Promise<IteratorResult<RuntimeOutput>>((resolve) => {
        this.waiter = resolve
      })
      if (result.done) return
      yield result.value
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPermissionWaitRejection(error: unknown): boolean {
  if (!isRecord(error)) return false
  const message =
    typeof error.message === 'string'
      ? error.message
      : typeof error.data === 'string'
        ? error.data
        : ''
  return error.code === -32603 && message.includes('waiting for a permission or question answer')
}

function accumulateUsage(turn: ActiveTurn, usage: unknown): void {
  if (!isRecord(usage)) return
  const next: Record<string, number> = { ...(turn.usage ?? {}) }
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number' && Number.isFinite(value)) next[key] = (next[key] ?? 0) + value
  }
  if (Object.keys(next).length > 0) turn.usage = next
}

/**
 * Antigravity ACP 会话（IRuntimeSession）：
 * - 活跃 turn 中输入并发发送 `session/prompt` 作为 steer；
 * - 只有最新（current）prompt 请求的 result 才是 turn 终态，被顶掉的旧请求 result 只是 ack；
 * - 等待 permission/question 时服务端拒绝 steer（-32603），放入延迟队列，当前 turn 结束后重发；
 * - turn 内多个 prompt result 的 usage 求和后作为最终 result 用量。
 */
export class AntigravityRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly outbox = new OutputQueue()
  private readonly deferredInputs: DeferredInput[] = []

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private activeTurn: ActiveTurn | null = null
  private closeRequested = false
  private closePromise: Promise<void> | undefined
  private cleanupPromise: Promise<void> | undefined
  private outboxClosed = false
  private terminatedEmitted = false
  private listenersDetached = false
  private lastContextUsage: { used: number; size: number } | null = null
  private currentModel: string | undefined

  private readonly onProcessGone = (): void => {
    this.handleProcessGone()
  }

  constructor(init: AntigravitySessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.currentModel = init.initialModel
    init.onUpdate((update) => this.handleUpdate(update))
    this.proc.on('exit', this.onProcessGone)
    this.proc.on('error', this.onProcessGone)
    this.conn.signal.addEventListener('abort', this.onProcessGone)
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._status === 'closing') return { disposition: 'dropped', reason: 'session-closing' }
    if (this._status === 'dead') return { disposition: 'dropped', reason: 'session-dead' }
    const turn = this.activeTurn
    if (turn && !turn.finalized) {
      this.sendPromptRequest(turn, input, false)
      return { disposition: 'accepted' }
    }
    this.startTurn(input)
    return { disposition: 'accepted' }
  }

  async *messages(): AsyncGenerator<RuntimeOutput> {
    try {
      for await (const output of this.outbox) yield output
    } finally {
      this.detachProcessListeners()
      await this.cleanup()
    }
    if (!this.closeRequested) throw new Error('Antigravity ACP process terminated unexpectedly')
  }

  async interrupt(_options?: InterruptOptions): Promise<InterruptOutcome> {
    const turn = this.activeTurn
    if (this._status !== 'turn-running' || !turn || turn.finalized) return { settled: true }
    if (turn.interruptRequested) return { settled: false }
    turn.interruptRequested = true
    try {
      await withAntigravityTimeout(
        this.conn.cancel({ sessionId: this.runtimeSessionId }) as unknown as Promise<unknown>,
        'session/cancel',
        ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
      )
    } catch (error) {
      if (error instanceof AntigravityRequestTimeoutError) return { settled: false }
      throw error
    }
    try {
      await withAntigravityTimeout(
        turn.terminal,
        'session/prompt cancellation',
        ANTIGRAVITY_INTERRUPT_SETTLE_TIMEOUT_MS,
      )
      return { settled: true }
    } catch (error) {
      if (error instanceof AntigravityRequestTimeoutError) return { settled: false }
      throw error
    }
  }

  getContextUsage(): Promise<RuntimeContextUsageResult> {
    if (!this.lastContextUsage) {
      return Promise.resolve({
        status: 'unavailable',
        reason: 'no_data',
        message: 'Antigravity 尚未上报上下文窗口用量。',
      })
    }
    const { used, size } = this.lastContextUsage
    return Promise.resolve({
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: used,
        maxTokens: size,
        rawMaxTokens: size,
        percentage: (used / size) * 100,
        source: 'antigravity.acp.usage_update',
        ...(this.currentModel ? { model: this.currentModel } : {}),
      },
    })
  }

  async close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.performClose()
    return this.closePromise
  }

  private async performClose(): Promise<void> {
    if (this._status === 'dead') {
      await this.cleanup()
      this.finishOutbox()
      return
    }
    this.closeRequested = true
    this._status = 'closing'
    if (this.activeTurn && !this.activeTurn.finalized) {
      this.flushTurnOutputs(this.activeTurn)
      this.pushInterruptedResult()
      this.forceFinalizeTurn(this.activeTurn)
    }
    const errors: unknown[] = []
    try {
      await withAntigravityTimeout(
        this.conn.closeSession({ sessionId: this.runtimeSessionId }) as unknown as Promise<unknown>,
        'session/close',
        ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
      )
    } catch (error) {
      errors.push(error)
    }
    try {
      await this.cleanup()
    } catch (error) {
      errors.push(error)
    }
    this.finishOutbox()
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Antigravity session close failed')
  }

  private startTurn(input: RuntimeInput): void {
    let resolveTerminal!: () => void
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve
    })
    const turn: ActiveTurn = {
      aggregator: new AntigravityChunkAggregator(),
      requests: [],
      latest: null,
      usage: undefined,
      interruptRequested: false,
      finalized: false,
      terminal,
      resolveTerminal,
    }
    this.activeTurn = turn
    this._status = 'turn-running'
    this.sendPromptRequest(turn, input, true)
  }

  private sendPromptRequest(turn: ActiveTurn, input: RuntimeInput, first: boolean): void {
    const request: PromptRequestState = {
      inputId: input.inputId,
      text: input.text,
      state: 'pending',
      inputConsumedEmitted: false,
      deferred: false,
    }
    turn.requests.push(request)
    turn.latest = request
    if (first) {
      request.inputConsumedEmitted = true
      this.outbox.push(turnStartedOutput())
      this.outbox.push(inputConsumedOutput(input.inputId))
    }
    Promise.resolve()
      .then(() =>
        this.conn.prompt({
          sessionId: this.runtimeSessionId,
          prompt: [{ type: 'text', text: input.text }],
        }),
      )
      .then((result) =>
        this.handlePromptResolved(turn, request, result as unknown as Record<string, unknown>),
      )
      .catch((error) => this.handlePromptRejected(turn, request, error))
  }

  private handlePromptResolved(
    turn: ActiveTurn,
    request: PromptRequestState,
    result: Record<string, unknown>,
  ): void {
    if (turn.finalized || this.activeTurn !== turn) return
    accumulateUsage(turn, result.usage)
    request.state = 'resolved'
    if (turn.latest !== request) {
      // 被顶掉的旧 prompt 提前 end_turn 只是 handoff ack：旧请求返回证明当前 steer 已被接受。
      this.confirmLatestInput(turn)
      return
    }
    this.confirmLatestInput(turn)
    this.flushTurnOutputs(turn)
    const stopReason = typeof result.stopReason === 'string' ? result.stopReason : undefined
    if (stopReason === 'cancelled' || turn.interruptRequested) {
      this.pushInterruptedResult()
    } else if (stopReason === 'end_turn' || stopReason === 'max_turn_requests') {
      const message = toSDKMessage({
        type: 'result',
        status: 'success',
        text: 'Turn completed',
        ...(turn.usage ? { usage: turn.usage } : {}),
      })
      this.outbox.push({ raw: message, normalized: [message], rawContentType: 'sdk_message' })
    } else {
      const message = toSDKMessage({
        type: 'result',
        status: 'error',
        text: stopReason ?? 'Antigravity turn stopped unexpectedly',
        ...(turn.usage ? { usage: turn.usage } : {}),
      })
      this.outbox.push({ raw: message, normalized: [message], rawContentType: 'error' })
    }
    this.forceFinalizeTurn(turn)
  }

  private handlePromptRejected(
    turn: ActiveTurn,
    request: PromptRequestState,
    error: unknown,
  ): void {
    if (turn.finalized || this.activeTurn !== turn) return
    request.state = 'rejected'
    if (isPermissionWaitRejection(error)) {
      this.deferInput(request)
      if (turn.latest !== request) return
      const previous = [...turn.requests]
        .reverse()
        .find((item) => item !== request && item.state === 'pending')
      if (previous) {
        turn.latest = previous
        return
      }
      this.pushErrorResult('当前输入在等待权限或问题回答时被拒绝，无法继续本轮')
      this.forceFinalizeTurn(turn)
      return
    }
    if (turn.latest !== request) return
    if (turn.interruptRequested) {
      this.flushTurnOutputs(turn)
      this.pushInterruptedResult()
    } else {
      this.flushTurnOutputs(turn)
      const message = error instanceof Error ? error.message : String(error)
      this.pushErrorResult(message || 'Antigravity 请求失败')
    }
    this.forceFinalizeTurn(turn)
  }

  private handleUpdate(update: Record<string, unknown>): void {
    const typed = update as AntigravitySessionUpdate
    if (typed.sessionUpdate === 'usage_update') {
      const used = Number(typed.used)
      const size = Number(typed.size)
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0)
        this.lastContextUsage = { used, size }
    }
    if (typed.sessionUpdate === 'config_option_update' && Array.isArray(typed.configOptions)) {
      const modelOption = (typed.configOptions as Array<Record<string, unknown>>).find(
        (option) => option?.id === 'model',
      )
      if (typeof modelOption?.currentValue === 'string')
        this.currentModel = modelOption.currentValue
    }
    const turn = this.activeTurn
    if (!turn || turn.finalized) return
    for (const item of turn.aggregator.put(typed)) this.pushAggregatorItem(item)
    if (
      turn.latest &&
      !turn.latest.inputConsumedEmitted &&
      !turn.requests.some((item) => item.state === 'pending' && item !== turn.latest)
    )
      this.confirmLatestInput(turn)
  }

  private confirmLatestInput(turn: ActiveTurn): void {
    const latest = turn.latest
    if (!latest || latest.inputConsumedEmitted) return
    latest.inputConsumedEmitted = true
    this.outbox.push(inputConsumedOutput(latest.inputId))
  }

  private deferInput(request: PromptRequestState): void {
    if (request.deferred) return
    request.deferred = true
    this.deferredInputs.push({ inputId: request.inputId, text: request.text })
  }

  private flushTurnOutputs(turn: ActiveTurn): void {
    for (const item of turn.aggregator.flush('flush')) this.pushAggregatorItem(item)
  }

  private pushAggregatorItem(item: AntigravityAggregatorItem): void {
    if (item.msg)
      this.outbox.push({
        raw: item.raw,
        normalized: [item.msg],
        rawContentType: item.rawContentType,
      })
    else this.outbox.push({ raw: item.raw, normalized: [], rawContentType: item.rawContentType })
  }

  private pushInterruptedResult(): void {
    const message = toSDKMessage({ type: 'interrupted' })
    this.outbox.push({ raw: message, normalized: [message], rawContentType: 'sdk_message' })
  }

  private pushErrorResult(text: string): void {
    const message = toSDKMessage({ type: 'result', status: 'error', text })
    this.outbox.push({ raw: message, normalized: [message], rawContentType: 'error' })
  }

  private forceFinalizeTurn(turn: ActiveTurn): void {
    if (turn.finalized) return
    turn.finalized = true
    if (this.activeTurn === turn) this.activeTurn = null
    if (this._status === 'turn-running') this._status = 'idle'
    turn.resolveTerminal()
    if (this._status === 'idle' && !this.closeRequested) {
      const next = this.deferredInputs.shift()
      if (next) this.startTurn(next)
    }
  }

  private handleProcessGone(): void {
    if (this._status === 'dead' || this._status === 'closing' || this.closeRequested) return
    this._status = 'dead'
    const turn = this.activeTurn
    if (turn && !turn.finalized) {
      this.flushTurnOutputs(turn)
      this.pushErrorResult('Antigravity ACP 进程异常退出')
      turn.finalized = true
      this.activeTurn = null
      turn.resolveTerminal()
    }
    this.finishOutbox()
  }

  private finishOutbox(): void {
    if (this.outboxClosed) return
    this.outboxClosed = true
    if (!this.terminatedEmitted) {
      this.terminatedEmitted = true
      const message = toSDKMessage({ type: 'terminated', reason: 'process_died' })
      this.outbox.push({ raw: message, normalized: [message], rawContentType: 'error' })
    }
    this.outbox.close()
  }

  private detachProcessListeners(): void {
    if (this.listenersDetached) return
    this.listenersDetached = true
    this.proc.off('exit', this.onProcessGone)
    this.proc.off('error', this.onProcessGone)
    this.conn.signal.removeEventListener('abort', this.onProcessGone)
  }

  private cleanup(): Promise<void> {
    if (!this.cleanupPromise) this.cleanupPromise = this.performCleanup()
    return this.cleanupPromise
  }

  private async performCleanup(): Promise<void> {
    this._status = 'dead'
    this.detachProcessListeners()
    await terminateAntigravityProcess(this.proc)
  }
}
