import {
  CONTINUATION_REQUESTED,
  JOB_ACTIVITY_CHANGED,
  SESSION_TERMINATED,
  SUBAGENT_ACTIVITY_CHANGED,
  TURN_ENDED,
  TURN_STARTED,
  TurnIdAllocator,
} from '../../session/control-facts'
import { serializeRawForStore } from '../../session/message-store/schema'
import type { SessionMessageWriter } from '../../session/message-store/sqlite-store'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeInput,
  RuntimeOutput,
  RuntimeSessionCloseContext,
} from '../interface'
import { assertManagedRuntimeType, type ManagedRuntimeType } from '../managed-runtime-manifest'
import { RUNTIME_INTERRUPT_FAILED_MESSAGE, RuntimeInterruptFailedError } from './worker-protocol'

/**
 * 关闭时活跃 turn 优雅收口的硬界。
 *
 * turn 已产出内容时通常 ~1s；超时即放弃优雅收口、强制关闭，由
 * appendFailureTerminal 写 dead 终态（closed 终态前在途 turn 必须已收口，
 * 只有 dead 能用 inFlightTurnId 标注在途 turn）。
 */
const CLOSE_TURN_DRAIN_TIMEOUT_MS = 3_000

/** await operation 与超时二选一；超时抛错并清理定时器。 */
function withBoundedTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      )
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** 读取适配器声明的 raw control fact 信号 type（非 control_fact / 非对象时返回 undefined）。 */
function controlFactType(output: RuntimeOutput): string | undefined {
  if (output.rawContentType !== 'control_fact') return undefined
  const raw = output.raw
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const type = (raw as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}

function controlFactText(output: RuntimeOutput): string | undefined {
  const raw = output.raw
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const text = (raw as { text?: unknown }).text
  return typeof text === 'string' && text.length > 0 ? text : undefined
}

export interface WorkerSessionOptions {
  session: IRuntimeSession
  runtimeType: ManagedRuntimeType
  writer: Pick<SessionMessageWriter, 'append' | 'close'>
  notifyCommitted(committedThrough: number): Promise<void>
  workerInstanceId?: string
  /** 关闭时活跃 turn 优雅收口的硬界（ms）；缺省 CLOSE_TURN_DRAIN_TIMEOUT_MS。 */
  closeTurnDrainTimeoutMs?: number
}

export type WorkerFailureCode =
  | 'RUNTIME_WORKER_CLOSE_FAILED'
  | 'RUNTIME_WORKER_EVENT_STREAM_FAILED'
  | 'RUNTIME_WORKER_INTERRUPT_FAILED'
  | 'RUNTIME_WORKER_START_FAILED'
  /** 会话级失败（受理超时、driver 报错等），message 携带真实根因。 */
  | 'RUNTIME_WORKER_SESSION_FAILED'

export function appendWorkerFailureTerminal(options: {
  writer: Pick<SessionMessageWriter, 'append'>
  runtimeType: ManagedRuntimeType
  error: unknown
  code: WorkerFailureCode
  message: string
  workerInstanceId?: string
  /** 终态时仍未收口的 turn（崩溃路径来不及写它的 TurnEnded），用于离线不变式核对。 */
  inFlightTurnId?: number
  /** 资源熔断/停滞诊断文案（Task 43445）；只有熔断相关的 close 失败才携带。 */
  notice?: string
  /** 本次关闭的触发原因（如 idle_timeout），用于事后定位；不改变 dead 异常本身。 */
  closeCause?: string
}): number {
  const timestamp = Date.now()
  const result = options.writer.append(
    {
      runtimeType: options.runtimeType,
      kind: 'raw',
      contentType: 'control_fact',
      refSeq: null,
      content: JSON.stringify({
        type: SESSION_TERMINATED,
        reason: 'dead',
        code: options.code,
        message: options.message,
        ...(options.closeCause ? { closeCause: options.closeCause } : {}),
        ...(options.notice ? { notice: options.notice } : {}),
        ...(options.workerInstanceId ? { workerInstanceId: options.workerInstanceId } : {}),
        ...(options.inFlightTurnId === undefined ? {} : { inFlightTurnId: options.inFlightTurnId }),
        // 关闭干净时 error 是 undefined：不能 JSON.parse(undefined)，否则终态写不出来。
        ...(options.error === undefined
          ? {}
          : { cause: JSON.parse(serializeRawForStore(options.error)) }),
      }),
      createdAt: timestamp,
    },
    [
      {
        runtimeType: options.runtimeType,
        kind: 'normalized',
        contentType: SESSION_TERMINATED,
        refSeq: null,
        content: JSON.stringify({
          reason: 'dead',
          code: options.code,
          message: options.message,
          ...(options.closeCause ? { closeCause: options.closeCause } : {}),
          ...(options.notice ? { notice: options.notice } : {}),
        }),
        createdAt: timestamp,
      },
    ],
  )
  return result.committedThrough
}

/** Worker-owned input boundary: durable user input always precedes Runtime acceptance. */
export class WorkerSession {
  private readonly session: IRuntimeSession
  private readonly runtimeType: ManagedRuntimeType
  private readonly writer: Pick<SessionMessageWriter, 'append' | 'close'>
  private readonly notifyCommitted: (committedThrough: number) => Promise<void>
  private readonly workerInstanceId: string | undefined
  private readonly closeTurnDrainTimeoutMs: number
  private consumerDone: Promise<void> | undefined
  private committedThrough = 0
  private closing = false
  private activeTurn = false
  /** 由 SubagentActivityChanged 维护；只有 DSH 适配器会产这条事实。 */
  private subagentActive = false
  /** 由 JobActivityChanged 维护；只有 DSH 适配器会产这条事实。 */
  private jobActive = false
  private readonly turnIds = new TurnIdAllocator()
  private currentTurnId: number | undefined
  private readonly inFlightInputs = new Set<Promise<PromptResult>>()
  private readonly turnTerminalWaiters = new Set<() => void>()
  /** 本 turn 由适配器声明的续跑 prompt（ContinuationRequested 信号），随 TurnEnded 落库。 */
  private pendingContinuationRequested: string | undefined
  private closePromise: Promise<{ committedThrough: number }> | undefined
  private failurePromise: Promise<{ committedThrough: number }> | undefined

  constructor(options: WorkerSessionOptions) {
    this.session = options.session
    const runtimeType: string | undefined = options.runtimeType
    if (!runtimeType) throw new Error('runtimeType is required for a managed Worker session')
    assertManagedRuntimeType(runtimeType)
    this.runtimeType = runtimeType
    this.writer = options.writer
    this.notifyCommitted = options.notifyCommitted
    this.workerInstanceId = options.workerInstanceId
    this.closeTurnDrainTimeoutMs = options.closeTurnDrainTimeoutMs ?? CLOSE_TURN_DRAIN_TIMEOUT_MS
  }

  input(input: RuntimeInput): Promise<PromptResult> {
    if (this.closing) {
      return Promise.resolve({ disposition: 'dropped', reason: 'session-closing' })
    }
    const pending = this.performInput(input)
    this.inFlightInputs.add(pending)
    void pending.finally(() => this.inFlightInputs.delete(pending)).catch(() => undefined)
    return pending
  }

  private async performInput(input: RuntimeInput): Promise<PromptResult> {
    const result = this.writer.append(
      {
        runtimeType: this.runtimeType,
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ role: 'user', content: input.text }),
      },
      [
        {
          runtimeType: this.runtimeType,
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: JSON.stringify({ text: input.text }),
        },
      ],
    )
    this.committedThrough = Math.max(this.committedThrough, result.committedThrough)
    this.notifyCommittedInBackground(result.committedThrough)
    // 只回答「接受/拒绝」；turn 开始与输入消费由适配器的 raw control fact 信号给出。
    return this.session.prompt(input)
  }

  startOutputConsumer(): Promise<void> {
    if (!this.consumerDone) this.consumerDone = this.consumeOutputs()
    return this.consumerDone
  }

  async interrupt(): Promise<InterruptOutcome> {
    if (this.closing) return { settled: true }
    if (!this.activeTurn) {
      // 父 turn 已结束但后台工作（子代理 / 后台命令）仍在跑：本轮没有终态可等，投递取消后立即返回。
      // 其他 runtime 不产这两条事实，保持原来的 no-op。
      if (!this.subagentActive && !this.jobActive) return { settled: true }
      await this.session.interrupt()
      return { settled: true }
    }
    const turnTerminal = this.waitForTurnTerminal()
    const outcome = await this.session.interrupt()
    // 未收口时不能等 turn 终态：本轮要等 Session close 时才由适配器收口。
    if (!outcome.settled) return outcome
    await turnTerminal
    return outcome
  }

  async close(options: RuntimeSessionCloseContext = {}): Promise<{ committedThrough: number }> {
    if (this.failurePromise) return this.failurePromise
    if (!this.closePromise) this.closePromise = this.performClose(options)
    return this.closePromise
  }

  private async performClose(
    options: RuntimeSessionCloseContext,
  ): Promise<{ committedThrough: number }> {
    this.closing = true
    this.pendingContinuationRequested = undefined
    const errors: unknown[] = []
    const closingNotice =
      typeof options.details?.notice === 'string' && options.details.notice.length > 0
        ? options.details.notice
        : undefined
    if (this.inFlightInputs.size > 0) {
      await Promise.allSettled([...this.inFlightInputs])
    }
    if (this.activeTurn) {
      const turnTerminal = this.waitForTurnTerminal()
      const drain = (async () => {
        // 关闭路径不做「优雅等待」：适配器若在自身预算内停不下 turn（如 CodeBuddy
        // 需要等 assistant 内容就绪才敢发中断），就交给紧随其后的 close 收口，
        // 不要在这里等满它的预算——那只会让 3s drain 必然超时、把正常关闭记成失败。
        const outcome = await this.session.interrupt({ forClose: true })
        if (outcome?.settled !== false) await turnTerminal
      })()
      // 超时后 drain 会被放弃，必须挂 catch，避免它的迟到 rejection 变成 unhandled。
      void drain.catch(() => undefined)
      try {
        await withBoundedTimeout(drain, this.closeTurnDrainTimeoutMs, 'active turn graceful drain')
      } catch (error) {
        errors.push(error)
      }
    }
    try {
      await this.session.close()
    } catch (error) {
      errors.push(error)
    }
    try {
      if (this.consumerDone) await this.consumerDone
    } catch (error) {
      errors.push(error)
    }
    // 失败收口（options.failure）：根因优先，关闭阶段的报错降级成 cause；
    // 关闭即便成功也不能写成 closed——这次收口本来就是失败。
    const failure = options.failure
    if (errors.length === 0 && failure === undefined) {
      try {
        const timestamp = Date.now()
        const result = this.writer.append(
          {
            runtimeType: this.runtimeType,
            kind: 'raw',
            contentType: 'control_fact',
            refSeq: null,
            content: JSON.stringify({
              type: SESSION_TERMINATED,
              reason: 'closed',
              ...(this.activeTurn && this.currentTurnId !== undefined
                ? { inFlightTurnId: this.currentTurnId }
                : {}),
              ...(options.closeInfo ? { closeInfo: options.closeInfo } : {}),
              ...(options.details ? { details: options.details } : {}),
            }),
            createdAt: timestamp,
          },
          [
            {
              runtimeType: this.runtimeType,
              kind: 'normalized',
              contentType: SESSION_TERMINATED,
              refSeq: null,
              content: JSON.stringify({
                reason: 'closed',
                ...(options.closeInfo?.closeCause
                  ? { closeCause: options.closeInfo.closeCause }
                  : {}),
                ...(closingNotice ? { notice: closingNotice } : {}),
              }),
              createdAt: timestamp,
            },
          ],
        )
        this.committedThrough = Math.max(this.committedThrough, result.committedThrough)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0 || failure !== undefined) {
      const closeFailure =
        errors.length === 0 ? undefined : errors.length === 1 ? errors[0] : { errors: [...errors] }
      try {
        await this.appendFailureTerminal(
          closeFailure,
          failure === undefined
            ? 'RUNTIME_WORKER_CLOSE_FAILED'
            : (failure.code as WorkerFailureCode),
          failure?.message ??
            `runtime close failed: ${errors.map((error) => this.errorMessage(error)).join('; ')}`,
          closingNotice,
          options.closeInfo?.closeCause,
        )
      } catch (persistError) {
        errors.push(persistError)
      }
    }

    try {
      this.writer.close()
    } catch (closeError) {
      errors.push(closeError)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'worker session close failed')
    return { committedThrough: this.committedThrough }
  }

  async fail(error: unknown): Promise<{ committedThrough: number }> {
    if (this.closePromise) return this.closePromise
    if (!this.failurePromise) this.failurePromise = this.performFail(error)
    return this.failurePromise
  }

  private async performFail(error: unknown): Promise<{ committedThrough: number }> {
    this.closing = true
    const errors: unknown[] = []
    try {
      await this.session.close()
    } catch (closeError) {
      errors.push(closeError)
    }
    try {
      if (this.consumerDone) await this.consumerDone
    } catch (consumerError) {
      if (consumerError !== error) errors.push(consumerError)
    }
    try {
      await this.appendFailureTerminal(
        error,
        error instanceof RuntimeInterruptFailedError
          ? 'RUNTIME_WORKER_INTERRUPT_FAILED'
          : 'RUNTIME_WORKER_EVENT_STREAM_FAILED',
        error instanceof RuntimeInterruptFailedError
          ? RUNTIME_INTERRUPT_FAILED_MESSAGE
          : this.errorMessage(error),
      )
    } catch (persistError) {
      errors.push(persistError)
    }
    try {
      this.writer.close()
    } catch (writerCloseError) {
      errors.push(writerCloseError)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'worker session failure cleanup failed')
    return { committedThrough: this.committedThrough }
  }

  private async appendFailureTerminal(
    error: unknown,
    code: WorkerFailureCode,
    message: string,
    notice?: string,
    closeCause?: string,
  ): Promise<void> {
    this.pendingContinuationRequested = undefined
    const committedThrough = appendWorkerFailureTerminal({
      writer: this.writer,
      runtimeType: this.runtimeType,
      error,
      code,
      message,
      workerInstanceId: this.workerInstanceId,
      ...(notice ? { notice } : {}),
      ...(closeCause ? { closeCause } : {}),
      ...(this.activeTurn && this.currentTurnId !== undefined
        ? { inFlightTurnId: this.currentTurnId }
        : {}),
    })
    this.committedThrough = Math.max(this.committedThrough, committedThrough)
    await this.notifyCommitted(this.committedThrough)
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /**
   * Fire-and-forget commit notification. The Message Store append is already
   * durable and synchronous; only Daemon projection may lag by the coalescing
   * window. Boundary watermarks (failure terminal, TurnEnded) stay awaited.
   */
  private notifyCommittedInBackground(committedThrough: number): void {
    try {
      void Promise.resolve(this.notifyCommitted(committedThrough)).catch((error) => {
        console.error('[runtime-worker] committed watermark notification failed:', error)
      })
    } catch (error) {
      console.error('[runtime-worker] committed watermark notification failed:', error)
    }
  }

  private async consumeOutputs(): Promise<void> {
    for await (const output of this.session.messages()) {
      await this.persistOutput(output)
    }
  }

  private async persistOutput(output: RuntimeOutput): Promise<void> {
    const factType = controlFactType(output)
    // 适配器宣告一个 turn 真正开始：框架分配 turnId 并落 TurnStarted 事实（唯一 turn 开始来源）。
    if (factType === TURN_STARTED) {
      await this.persistTurnStarted()
      return
    }
    // 子代理活跃性：记录给无 turn 中断用，并继续落库交给 daemon 投影。
    if (factType === SUBAGENT_ACTIVITY_CHANGED) {
      this.subagentActive = (output.raw as { active?: unknown }).active === true
    }
    // 后台命令活跃性：同样记录给无 turn 中断用，并继续落库交给 daemon 投影。
    if (factType === JOB_ACTIVITY_CHANGED) {
      this.jobActive = (output.raw as { active?: unknown }).active === true
    }
    // 续跑信号：缓存到本轮终态，随 TurnEnded 落 continuationPrompt（不单独落库）。
    if (factType === CONTINUATION_REQUESTED) {
      const text = controlFactText(output)
      if (text !== undefined) this.pendingContinuationRequested = text
      return
    }
    const result = this.writer.append(
      {
        runtimeType: this.runtimeType,
        kind: 'raw',
        contentType: output.rawContentType,
        refSeq: null,
        content: serializeRawForStore(output.raw),
      },
      output.normalized.map((message) => ({
        runtimeType: this.runtimeType,
        kind: 'normalized' as const,
        contentType: 'sdk_message' as const,
        refSeq: null,
        content: serializeRawForStore(message),
      })),
    )
    this.committedThrough = Math.max(this.committedThrough, result.committedThrough)
    this.notifyCommittedInBackground(result.committedThrough)
    await this.persistTurnTerminal(output)
  }

  private async persistTurnStarted(): Promise<void> {
    const turnId = this.turnIds.allocate()
    this.currentTurnId = turnId
    this.activeTurn = true
    const result = this.writer.append(
      {
        runtimeType: this.runtimeType,
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: TURN_STARTED, turnId }),
      },
      [],
    )
    this.committedThrough = Math.max(this.committedThrough, result.committedThrough)
    this.notifyCommittedInBackground(result.committedThrough)
  }

  private async persistTurnTerminal(output: RuntimeOutput): Promise<void> {
    for (const message of output.normalized) {
      const resultMessage = message as unknown as {
        type?: string
        subtype?: string
        is_error?: boolean
        terminal_reason?: string
        result?: unknown
        errors?: unknown
      }
      if (resultMessage.type !== 'result') continue
      const failed = resultMessage.is_error === true || resultMessage.subtype !== 'success'
      // 续跑只在本轮 completed 时并入；无论结果如何，每个终态后都清空缓存，禁止串到下一轮。
      const continuation = failed ? undefined : this.pendingContinuationRequested
      this.pendingContinuationRequested = undefined
      const fact: Record<string, unknown> = {
        type: TURN_ENDED,
        outcome: failed ? 'turn-error' : 'completed',
        ...(this.currentTurnId === undefined ? {} : { turnId: this.currentTurnId }),
      }
      // aborted_* 只由适配器在主动中断时产出（interrupted 映射，或 Claude SDK 原生 abort）；
      // API 失败走 turn-error 且不带 terminal_reason。因此不按 runtime 白名单限定。
      if (
        resultMessage.terminal_reason === 'aborted_streaming' ||
        resultMessage.terminal_reason === 'aborted_tools'
      ) {
        fact.interrupted = true
      }
      if (failed) {
        const errorMessage = this.resultErrorMessage(resultMessage)
        if (errorMessage) fact.errorMessage = errorMessage
      } else if (continuation !== undefined) {
        fact.continuationPrompt = continuation
      }
      const committed = this.writer.append(
        {
          runtimeType: this.runtimeType,
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify(fact),
        },
        [],
      )
      this.committedThrough = Math.max(this.committedThrough, committed.committedThrough)
      await this.notifyCommitted(committed.committedThrough)
      this.finishActiveTurn()
      return
    }
  }

  private waitForTurnTerminal(): Promise<void> {
    if (!this.activeTurn) return Promise.resolve()
    return new Promise<void>((resolve) => this.turnTerminalWaiters.add(resolve))
  }

  private finishActiveTurn(): void {
    this.activeTurn = false
    for (const resolve of this.turnTerminalWaiters) resolve()
    this.turnTerminalWaiters.clear()
  }

  private resultErrorMessage(message: { result?: unknown; errors?: unknown }): string | undefined {
    if (Array.isArray(message.errors) && message.errors.length > 0) {
      const first = message.errors[0]
      if (typeof first === 'string' && first.length > 0) return first
      if (first != null) return String(first)
    }
    return typeof message.result === 'string' && message.result.length > 0
      ? message.result
      : undefined
  }
}
