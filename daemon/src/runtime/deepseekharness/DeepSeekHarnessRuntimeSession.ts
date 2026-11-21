import type { ChildProcess } from 'node:child_process'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeOutput,
} from '../interface'
import {
  inputConsumedOutput,
  jobActivityOutput,
  subagentActivityOutput,
  turnStartedOutput,
} from '../shared/turn-started'
import { type RuntimeMessage, toSDKMessage } from '../types'
import { RuntimeInterruptFailedError } from '../worker/worker-protocol'
import type { DeepSeekHarnessClient, DeepSeekHarnessNotification } from './client-connection'
import {
  DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS,
  DEEPSEEK_HARNESS_PROCESS_SIGNAL_GRACE_MS,
  DeepSeekHarnessRequestTimeoutError,
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessTimeout,
} from './process-cleanup'

export interface DeepSeekHarnessSessionInit {
  sessionId: number
  runtimeSessionId: string
  client: DeepSeekHarnessClient
  proc: ChildProcess
  /** Resolved model context window, when the provider declares one (for example a [1m] suffix). */
  contextWindow?: number
}

interface ActiveTurn {
  turn: number
  ended: Promise<void>
  resolveEnded(): void
}

interface DshSessionEvent {
  type?: string
  data?: Record<string, unknown>
}

/**
 * Event-driven DeepSeek Harness session over the BeeCodeAI-owned app surface (S).
 *
 * DSH durable session events are the single source of turn lifecycle and
 * assistant/tool content. The adapter translates them into RuntimeOutput:
 *   - acceptance has two evidence paths: the session/prompt reply, and the
 *     plugin's input.consumed notification emitted when the message lands in
 *     DSH's inbox (steer→next-step, queue→next-turn) — both mean the input is
 *     durably spliced. prompt() races them so a slow reply cannot turn an
 *     already-accepted delivery into a failed one; whichever arrives first
 *     produces exactly one InputConsumed (recordInputConsumed dedupes).
 *   - turn/start (any turn, including tool-jobs autonomous turns) becomes the
 *     TurnStarted control fact and drives running status.
 *   - turn/end becomes the terminal result that the framework materializes as
 *     TurnEnded.
 *   - assistant/message and tool/call|result become normalized RuntimeMessages.
 *   - step/turn boundaries are kept as raw-only diagnostic facts; they are
 *     internal bookkeeping, not user-facing conversation content, so they are
 *     not normalized into the app timeline.
 */
export class DeepSeekHarnessRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private readonly client: DeepSeekHarnessClient
  private readonly proc: ChildProcess

  private status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private activeTurn: ActiveTurn | null = null
  /**
   * 是否有后台子代理在跑；驱动「运行中」状态与无 turn 中断。
   *
   * 插件只在 0 → >0 / >0 → 0 跃迁时上报一次，childId 只是触发这次跃迁的子代理：
   * 首个启动和最后结束的往往不是同一个，按 childId 记账会漏掉归零，会话就永久「运行中」。
   */
  private subagentActive = false
  /**
   * 活跃的后台命令（DSH job）id 集合；由 `job/registered` / `job/settled` 维护。
   * 用集合而不是布尔，逐条消费所有命令的起止；0 ↔ >0 跃迁时产一条 `JobActivityChanged`。
   */
  private readonly activeJobs = new Set<string>()
  /** 已产过 `InputConsumed` 的 inputId，保证同一输入只落一条 durable 回执。 */
  private readonly consumedInputIds = new Set<string>()
  /** 等「这条 inputId 已受理」的 settle 函数：prompt() 用它和回包竞速。 */
  private readonly consumedWaiters = new Map<string, () => void>()
  private agentRunning = false
  private dead = false
  private closeRequested = false
  private closePromise: Promise<void> | undefined
  private cleanupPromise: Promise<void> | undefined
  private interruptFailure: RuntimeInterruptFailedError | undefined
  private runtimeFailure: Error | undefined
  private contextWindow: number | undefined
  private usage: { used?: number; size?: number } | undefined
  private readonly outputs: RuntimeOutput[] = []
  private readonly waiters: Array<() => void> = []

  constructor(init: DeepSeekHarnessSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.client = init.client
    this.proc = init.proc
    this.contextWindow = init.contextWindow
    this.client.onNotification((notification) => {
      this.onNotification(notification)
    })
    this.client.onClose((error) => {
      this.onProcessClosed(error)
    })
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this.status === 'closing') return { disposition: 'dropped', reason: 'session-closing' }
    if (this.status === 'dead') return { disposition: 'dropped', reason: 'session-dead' }
    const delivery = this.decideDelivery()
    // 两条证据竞速：回包，或「消息已持久化进队列」的受理事实（插件 input.consumed）。
    // 回包偶尔会慢过预算（6019 里受理只用了 0.74 秒，回包却超过 2 秒），
    // 只认回包会把已经受理的投递判成失败，进而杀掉整段会话。
    const consumed = new Promise<void>((resolve) => {
      this.consumedWaiters.set(input.inputId, resolve)
    })
    const request = this.client.request('session/prompt', {
      sessionId: this.runtimeSessionId,
      inputId: input.inputId,
      text: input.text,
      delivery,
    })
    // 回包在竞速后仍可能迟到失败，挂一个空的 catch，避免变成 unhandled rejection。
    request.catch(() => undefined)
    try {
      const first = await withDeepSeekHarnessTimeout(
        Promise.race([
          request.then((result) => ({ kind: 'reply' as const, result })),
          consumed.then(() => ({ kind: 'receipt' as const })),
        ]),
        'session/prompt',
      )
      if (first.kind === 'receipt') {
        this.recordInputConsumed(input.inputId)
        return { disposition: 'accepted' }
      }
      const result = first.result
      if (typeof result.messageId !== 'string' || result.messageId.length === 0) {
        return {
          disposition: 'failed',
          reason: 'DeepSeek Harness session/prompt 未返回 messageId',
        }
      }
      // `session/prompt` 成功 = DSH 已同步 `agent/inbox/spliced`（steer→next-step、
      // queue→next-turn 都走 `send()` → `inbox.splice()` → `Session.append()`，durable）。
      // 受理点即持久化点 ⇒ 成功即产 `InputConsumed`，不再依赖更晚的 `user/message`。
      this.recordInputConsumed(input.inputId)
      return { disposition: 'accepted' }
    } catch (error) {
      if (this.dead) return { disposition: 'dropped', reason: 'session-dead' }
      return {
        disposition: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      }
    } finally {
      // 竞速结束（含超时）就清掉 waiter，回执迟到时不再持有引用。
      this.consumedWaiters.delete(input.inputId)
    }
  }

  async *messages(): AsyncGenerator<RuntimeOutput> {
    while (true) {
      if (this.outputs.length > 0) {
        yield this.outputs.shift() as RuntimeOutput
        continue
      }
      if (this.dead) break
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
      })
    }
    while (this.outputs.length > 0) yield this.outputs.shift() as RuntimeOutput
    if (this.dead && !this.closeRequested) {
      const terminated = toSDKMessage({ type: 'terminated', reason: 'process_died' })
      yield { raw: terminated, normalized: [terminated], rawContentType: 'error' }
      throw (
        this.interruptFailure ?? this.runtimeFailure ?? new Error('DeepSeek Harness 进程意外退出')
      )
    }
  }

  async interrupt(): Promise<InterruptOutcome> {
    if (this.status === 'closing' || this.status === 'dead') return { settled: true }
    const active = this.activeTurn
    if (active === null) {
      // 父 turn 已结束、仍有后台子代理或后台命令在跑：本轮没有终态可等，投递取消后立即返回；
      // 子代理 / 命令结束后状态自然回落。
      if (!this.subagentActive && this.activeJobs.size === 0) return { settled: true }
      try {
        await withDeepSeekHarnessTimeout(
          this.client.request('session/cancel', { sessionId: this.runtimeSessionId }),
          'session/cancel',
        )
      } catch (error) {
        return this.failInterrupt(error)
      }
      // cancel 后 DSH 可能只结束 turn，不再补 job/settled；给 settle 一个短窗口，超时主动收口。
      this.settleBackgroundAfterInterrupt()
      return { settled: true }
    }
    if (this.status !== 'turn-running') {
      // turn 已结束但 activeTurn 还没清：同样要把后台活动收口，否则状态会卡住。
      this.settleBackgroundAfterInterrupt()
      return { settled: true }
    }
    try {
      await withDeepSeekHarnessTimeout(
        this.client.request('session/cancel', { sessionId: this.runtimeSessionId }),
        'session/cancel',
      )
    } catch (error) {
      return this.failInterrupt(error)
    }
    try {
      await withDeepSeekHarnessTimeout(
        active.ended,
        'session/cancel settle',
        DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS,
      )
    } catch (error) {
      // Process death settles the turn through onProcessClosed; nothing to collect.
      if (this.dead || this.activeTurn !== active) return { settled: true }
      // A non-timeout settle error is a real cancellation failure.
      if (!(error instanceof DeepSeekHarnessRequestTimeoutError)) return this.failInterrupt(error)
      // DSH acknowledged the cancel but skipped `turn/end` (observed when the
      // abort lands during an in-flight model attempt). The turn is aborted;
      // collect the terminal locally and keep the session usable for the
      // continuation instead of fail-closing it after the settle timeout.
      this.finalizeInterruptedTurn(active)
    }
    // turn 已收口，但中断前启动的后台命令/子代理可能没有 settle 事件；同步收口避免状态卡住。
    this.settleBackgroundAfterInterrupt()
    return { settled: true }
  }

  private async failInterrupt(error: unknown): Promise<never> {
    const failure = this.interruptFailure ?? new RuntimeInterruptFailedError(error)
    this.interruptFailure = failure
    try {
      await this.cleanup()
    } catch (cleanupError) {
      throw new RuntimeInterruptFailedError(
        new AggregateError([error, cleanupError], 'DeepSeek Harness 中断清理失败'),
      )
    }
    throw failure
  }

  /** Collect a cancelled-but-unreported turn as an explicit aborted terminal. */
  private finalizeInterruptedTurn(active: ActiveTurn): void {
    if (this.activeTurn !== active) return
    this.activeTurn = null
    if (this.status !== 'closing' && this.status !== 'dead') this.status = 'idle'
    active.resolveEnded()
    const reason = { kind: 'aborted', reason: { kind: 'user' } }
    const raw = { type: 'turn/end', data: { turn: active.turn, reason } }
    this.push(turnTerminalOutput('aborted', reason, raw))
    this.pushRawOnly(raw)
  }

  async close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.performClose()
    return this.closePromise
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    const used = this.usage?.used
    const size = this.usage?.size
    if (typeof used !== 'number' || typeof size !== 'number' || size <= 0) {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: '无法获取 DeepSeek Harness 上下文窗口状态。',
      }
    }
    return {
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: used,
        maxTokens: size,
        rawMaxTokens: size,
        percentage: (used / size) * 100,
        source: 'deepseekharness.session.usage',
      },
    }
  }

  private decideDelivery(): 'queue' | 'steer' {
    return this.activeTurn !== null || this.agentRunning ? 'steer' : 'queue'
  }

  private onNotification(notification: DeepSeekHarnessNotification): void {
    const params = notification.params
    if (typeof params.sessionId === 'string' && params.sessionId !== this.runtimeSessionId) return
    if (notification.method === 'session.event') {
      this.onSessionEvent(params.event)
      return
    }
    if (notification.method === 'input.consumed') {
      this.onInputConsumed(params)
      return
    }
    if (notification.method === 'session.status') {
      this.onStatus(params)
    }
    if (notification.method === 'subagent.activity') {
      this.onSubagentActivity(params)
    }
  }

  private onSessionEvent(raw: unknown): void {
    if (raw === null || typeof raw !== 'object') return
    const event = raw as DshSessionEvent
    const type = event.type
    const data = (event.data ?? {}) as Record<string, unknown>
    try {
      switch (type) {
        case 'turn/start':
          this.beginTurn(typeof data.turn === 'number' ? data.turn : undefined, raw)
          return
        case 'turn/end':
          this.endTurn(data, raw)
          return
        case 'step/start':
        case 'step/end':
          this.pushRawOnly(raw)
          return
        case 'compaction/end': {
          // 成功的 compaction/end 产一条统一标记；失败（带 error）只落 raw。
          const error = data.error
          const failed = typeof error === 'string' && error.length > 0
          this.push({
            raw,
            normalized: failed
              ? []
              : [toSDKMessage({ type: 'system', subtype: 'context_compaction', data: {} })],
            rawContentType: 'durable_event',
          })
          return
        }
        case 'assistant/message':
          this.pushAssistantMessage(data, raw)
          return
        case 'tool/call':
          this.pushToolCall(data, raw)
          return
        case 'tool/result':
          this.pushToolResult(data, raw)
          return
        case 'job/registered':
          this.onJobEvent(data, true)
          this.pushRawOnly(raw)
          return
        case 'job/settled':
          this.onJobEvent(data, false)
          this.pushRawOnly(raw)
          return
        case 'request/context':
          if (typeof data.contextWindow === 'number') this.contextWindow = data.contextWindow
          this.pushRawOnly(raw)
          return
        default:
          // raw 忠实记录：未列举的 session event 一律落 raw、不产 normalized；
          // compaction/start|summary|prune 等由此落 raw。若确认存在"确定性刷屏"事件再显式排除。
          this.pushRawOnly(raw)
          return
      }
    } catch (error) {
      // Turn/step detail projection is best effort: a malformed event must never
      // take down the session's output stream.
      console.error(
        '[deepseekharness] failed to project session event ' +
          String(type) +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
    }
  }

  private beginTurn(turn: number | undefined, raw: unknown): void {
    this.status = 'turn-running'
    let resolveEnded: () => void = () => undefined
    const ended = new Promise<void>((resolve) => {
      resolveEnded = resolve
    })
    this.activeTurn = { turn: turn ?? 0, ended, resolveEnded }
    this.push(turnStartedOutput())
    this.pushRawOnly(raw)
  }

  private endTurn(data: Record<string, unknown>, raw: unknown): void {
    const active = this.activeTurn
    this.activeTurn = null
    if (this.status !== 'closing' && this.status !== 'dead') this.status = 'idle'
    if (active) active.resolveEnded()
    const reason = data.reason
    const kind =
      reason !== null &&
      typeof reason === 'object' &&
      typeof (reason as { kind?: unknown }).kind === 'string'
        ? ((reason as { kind: string }).kind as string)
        : 'completed'
    if (active) this.push(turnTerminalOutput(kind, reason, raw))
    this.pushRawOnly(raw)
  }

  private onInputConsumed(params: Record<string, unknown>): void {
    const inputId = params.inputId
    if (typeof inputId !== 'string' || inputId.length === 0) return
    // 插件在消息落进 inbox 时就发这条通知，可能早于 session/prompt 的回包；
    // 它和「回包成功」是同一件事的两条证据，recordInputConsumed 按 inputId 去重。
    this.recordInputConsumed(inputId)
  }

  /** 每个 inputId 只产一条 `InputConsumed` control fact（受理成功与插件 `input.consumed` 兜底两条路径会重复）。 */
  private recordInputConsumed(inputId: string): void {
    if (this.consumedInputIds.has(inputId)) return
    this.consumedInputIds.add(inputId)
    const settle = this.consumedWaiters.get(inputId)
    if (settle !== undefined) {
      this.consumedWaiters.delete(inputId)
      settle()
    }
    this.push(inputConsumedOutput(inputId))
  }

  /**
   * 中断后 DSH 可能只结束 turn、不再补 job/settled 或子代理结束事件。
   * cancel 已成功时同步收口，避免会话永久停在「后台任务」；
   * 之后真的到达的 settle 事件不会重复发信号（集合已空，0↔0 不跃迁）。
   */
  private settleBackgroundAfterInterrupt(): void {
    if (this.subagentActive) {
      this.subagentActive = false
      this.push(subagentActivityOutput(false))
    }
    if (this.activeJobs.size > 0) {
      this.activeJobs.clear()
      this.push(jobActivityOutput(false))
    }
  }

  private onSubagentActivity(params: Record<string, unknown>): void {
    const active = params.active === true
    if (active === this.subagentActive) return
    this.subagentActive = active
    this.push(subagentActivityOutput(active))
  }

  /** 后台命令起止：维护活跃集合，只在 0 ↔ >0 跃迁时产一条状态信号。 */
  private onJobEvent(data: Record<string, unknown>, active: boolean): void {
    const jobId = data.jobId
    if (typeof jobId !== 'string' || jobId.length === 0) return
    const wasEmpty = this.activeJobs.size === 0
    if (active) this.activeJobs.add(jobId)
    else this.activeJobs.delete(jobId)
    const isEmpty = this.activeJobs.size === 0
    if (wasEmpty === isEmpty) return
    this.push(jobActivityOutput(!isEmpty))
  }

  private onStatus(params: Record<string, unknown>): void {
    if (params.status === 'running') this.agentRunning = true
    else if (params.status === 'idle') this.agentRunning = false
  }

  private pushAssistantMessage(data: Record<string, unknown>, raw: unknown): void {
    const message = data.message
    const content =
      message !== null &&
      typeof message === 'object' &&
      Array.isArray((message as { content?: unknown }).content)
        ? ((message as { content: unknown[] }).content as unknown[])
        : []
    const runtimeMessages: RuntimeMessage[] = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const record = block as Record<string, unknown>
      if (record.type === 'text' && typeof record.text === 'string' && record.text.length > 0) {
        runtimeMessages.push({ type: 'text', content: record.text })
      } else if (
        record.type === 'reasoning' &&
        typeof record.text === 'string' &&
        record.text.length > 0
      ) {
        runtimeMessages.push({ type: 'thinking', content: record.text })
      }
    }
    this.updateUsage(data.usage)
    this.push({
      raw,
      normalized: runtimeMessages.map((message) => toSDKMessage(message)),
      rawContentType: 'durable_event',
    })
  }

  private pushToolCall(data: Record<string, unknown>, raw: unknown): void {
    const id = typeof data.callId === 'string' ? data.callId : undefined
    if (id === undefined) {
      this.push({ raw, normalized: [], rawContentType: 'durable_event' })
      return
    }
    const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'unknown'
    let input: unknown = data.arguments
    if (typeof data.arguments === 'string') {
      try {
        input = JSON.parse(data.arguments)
      } catch {
        input = data.arguments
      }
    }
    this.push({
      raw,
      normalized: [toSDKMessage({ type: 'tool_use', id, name, input })],
      rawContentType: 'durable_event',
    })
  }

  private pushToolResult(data: Record<string, unknown>, raw: unknown): void {
    const message =
      data.message !== null && typeof data.message === 'object'
        ? (data.message as Record<string, unknown>)
        : undefined
    const content = Array.isArray(message?.content) ? (message.content as unknown[]) : []
    const block =
      content.length > 0 && content[0] !== null && typeof content[0] === 'object'
        ? (content[0] as Record<string, unknown>)
        : undefined
    // v4：toolCallId/isError/正文都在 message 上（正文即 message.content 块数组）；
    // v0–v3：在 message.content[0] 包装块上（block.content 才是正文）。
    const v4Shape = typeof message?.toolCallId === 'string'
    const toolUseId = v4Shape
      ? (message?.toolCallId as string)
      : typeof block?.toolCallId === 'string'
        ? block.toolCallId
        : undefined
    if (toolUseId === undefined) {
      this.push({ raw, normalized: [], rawContentType: 'durable_event' })
      return
    }
    const resultText = extractToolResultText(v4Shape ? message?.content : block?.content)
    this.push({
      raw,
      normalized: [
        toSDKMessage({
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: resultText,
          is_error: v4Shape ? message?.isError === true : block?.isError === true,
        }),
      ],
      rawContentType: 'durable_event',
    })
  }

  private updateUsage(usage: unknown): void {
    if (usage === null || typeof usage !== 'object') return
    const record = usage as Record<string, unknown>
    const input = typeof record.inputTokens === 'number' ? record.inputTokens : undefined
    const output = typeof record.outputTokens === 'number' ? record.outputTokens : undefined
    const total =
      typeof record.totalTokens === 'number'
        ? record.totalTokens
        : input !== undefined && output !== undefined
          ? input + output
          : undefined
    if (total === undefined) return
    this.usage = { used: total, size: this.contextWindow }
  }

  /** 内部 step/turn 边界只作为 raw 诊断事实留存，不进入用户消息流。 */
  private pushRawOnly(raw: unknown): void {
    this.push({ raw, normalized: [], rawContentType: 'durable_event' })
  }

  private push(output: RuntimeOutput): void {
    this.outputs.push(output)
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter()
  }

  private wakeAll(): void {
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) waiter()
  }

  private onProcessClosed(error: Error | undefined): void {
    this.dead = true
    this.subagentActive = false
    this.activeJobs.clear()
    if (this.status !== 'closing') this.status = 'dead'
    if (error && !this.closeRequested && this.interruptFailure === undefined) {
      this.runtimeFailure = error
    }
    // A process that dies mid-turn must settle the pending turn so an in-flight
    // interrupt cannot wait out its full settle timeout.
    const active = this.activeTurn
    this.activeTurn = null
    if (active) active.resolveEnded()
    this.wakeAll()
  }

  private async performClose(): Promise<void> {
    this.closeRequested = true
    if (this.status !== 'dead') this.status = 'closing'
    const errors: unknown[] = []
    try {
      await withDeepSeekHarnessTimeout(this.client.request('shutdown', {}), 'shutdown')
    } catch (error) {
      errors.push(error)
    }
    try {
      await this.cleanup()
    } catch (error) {
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'DeepSeek Harness 会话关闭失败')
  }

  private cleanup(): Promise<void> {
    if (!this.cleanupPromise) this.cleanupPromise = this.performCleanup()
    return this.cleanupPromise
  }

  private async performCleanup(): Promise<void> {
    this.status = 'dead'
    await terminateDeepSeekHarnessProcess(this.proc, DEEPSEEK_HARNESS_PROCESS_SIGNAL_GRACE_MS)
    // Safety net: if the exit notification was already consumed, still end the
    // output stream so the worker consumer can finish.
    this.dead = true
    this.wakeAll()
  }
}

function turnTerminalOutput(kind: string, reason: unknown, raw: unknown): RuntimeOutput {
  if (kind === 'aborted' || kind === 'interrupted') {
    const message = toSDKMessage({ type: 'interrupted' })
    return { raw, normalized: [message], rawContentType: 'durable_event' }
  }
  if (kind === 'completed') {
    // 成功终态用空文案：App 的 result-handler 会兜底显示「Turn 完成 · Ns」。
    const message = toSDKMessage({ type: 'result', status: 'success', text: '' })
    return { raw, normalized: [message], rawContentType: 'durable_event' }
  }
  const failureMessage = readTurnFailureMessage(reason)
  const text =
    kind === 'blocked'
      ? 'DeepSeek Harness 回合被阻塞'
      : kind === 'max-tokens'
        ? 'DeepSeek Harness 达到输出 token 上限'
        : (failureMessage ?? `DeepSeek Harness 回合结束：${kind}`)
  const message = toSDKMessage({ type: 'result', status: 'error', text })
  return { raw, normalized: [message], rawContentType: 'durable_event' }
}

function readTurnFailureMessage(reason: unknown): string | undefined {
  if (reason === null || typeof reason !== 'object') return undefined
  const error = (reason as { error?: unknown }).error
  if (error !== null && typeof error === 'object') {
    // 错误码透传：管理员靠稳定错误码（如 REQUEST_EXTENSION/MISSING_CREDENTIAL）
    // 判断问题类别（43867 排查教训），只有 message 时无法分类。
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) {
      const code = (error as { code?: unknown }).code
      return typeof code === 'string' && code.length > 0 ? `${message} (${code})` : message
    }
  }
  const message = (reason as { message?: unknown }).message
  return typeof message === 'string' && message.length > 0 ? message : undefined
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content
    .map((block) => {
      if (
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text'
      ) {
        const text = (block as { text?: unknown }).text
        return typeof text === 'string' ? text : ''
      }
      return JSON.stringify(block)
    })
    .join('\n')
}
