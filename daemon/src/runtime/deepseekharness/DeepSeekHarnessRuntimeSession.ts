import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import { InputInbox, type QueuedInput } from '../shared/input-inbox'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'
import { RuntimeInterruptFailedError } from '../worker/worker-protocol'
import { DeepSeekHarnessChunkAggregator } from './chunk-aggregator'
import type { DeepSeekHarnessSessionUpdateHandler } from './client-connection'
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
  conn: ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: DeepSeekHarnessSessionUpdateHandler): void
  takePermissionFailure(): Error | undefined
}

interface ActiveTurn {
  interruptRequested: boolean
  cancelConfirmed: boolean
  cancelSettled: Promise<void>
  resolveCancelSettled(): void
  interruptionCompleted: boolean
  settled: Promise<void>
  resolveSettled(): void
}

export class DeepSeekHarnessRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly onUpdateConnection: (handler: DeepSeekHarnessSessionUpdateHandler) => void
  private readonly takePermissionFailure: () => Error | undefined
  readonly #inputQueue = new InputInbox<QueuedInput<SDKUserMessage>>()

  private status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private activeTurn: ActiveTurn | null = null
  private closeRequested = false
  private closePromise: Promise<void> | undefined
  private cleanupPromise: Promise<void> | undefined
  private interruptFailure: RuntimeInterruptFailedError | undefined
  private runtimeFailure: Error | undefined
  private usage: { used?: number; size?: number } | undefined

  constructor(init: DeepSeekHarnessSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.onUpdateConnection = init.onUpdate
    this.takePermissionFailure = init.takePermissionFailure
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this.status === 'closing') return { disposition: 'dropped', reason: 'session-closing' }
    if (this.status === 'dead') return { disposition: 'dropped', reason: 'session-dead' }
    const accepted = await this.#inputQueue.push({
      inputId: input.inputId,
      message: {
        type: 'user',
        message: { role: 'user', content: input.text },
        parent_tool_use_id: null,
      } as unknown as SDKUserMessage,
    })
    if (!accepted) return { disposition: 'dropped', reason: this.currentDropReason() }
    // 输入只是入队；真正开始 turn 的位置在 messages() 取队处，那里产 TurnStarted + InputConsumed。
    return { disposition: 'accepted' }
  }

  async *messages(): AsyncGenerator<import('../interface').RuntimeOutput> {
    let resolveShutdown: (() => void) | undefined
    const shutdown = new Promise<void>((resolve) => {
      resolveShutdown = resolve
    })
    const onProcessEnd = (): void => {
      if (this.status !== 'dead') {
        this.status = 'dead'
        resolveShutdown?.()
      }
    }
    this.proc.on('exit', onProcessEnd)
    this.proc.on('error', onProcessEnd)
    this.conn.signal.addEventListener('abort', onProcessEnd)

    try {
      while (this.status !== 'dead') {
        const { value: queued, done } = await Promise.race([
          this.#inputQueue[Symbol.asyncIterator]().next(),
          shutdown.then(() => ({ value: undefined, done: true as const })),
        ])
        if (done) break
        if (!queued) continue
        const text = extractTextContent(queued.message)
        if (!text) continue

        this.status = 'turn-running'
        yield turnStartedOutput()
        yield inputConsumedOutput(queued.inputId)
        let resolveCancelSettled!: () => void
        let resolveSettled!: () => void
        const activeTurn: ActiveTurn = {
          interruptRequested: false,
          cancelConfirmed: false,
          cancelSettled: new Promise<void>((resolve) => {
            resolveCancelSettled = resolve
          }),
          resolveCancelSettled: () => resolveCancelSettled(),
          interruptionCompleted: false,
          settled: new Promise<void>((resolve) => {
            resolveSettled = resolve
          }),
          resolveSettled: () => resolveSettled(),
        }
        this.activeTurn = activeTurn
        const aggregator = new DeepSeekHarnessChunkAggregator()
        const pending: import('../interface').RuntimeOutput[] = []
        let turnUsage: { used?: number; size?: number } | undefined
        let completed = false
        this.onUpdateConnection((update) => {
          aggregator.put(update)
          if (update.sessionUpdate === 'usage_update') {
            turnUsage = {
              ...(typeof update.used === 'number' ? { used: update.used } : {}),
              ...(typeof update.size === 'number' ? { size: update.size } : {}),
            }
            this.usage = turnUsage
          }
        })

        this.conn
          .prompt({ sessionId: this.runtimeSessionId, prompt: [{ type: 'text', text }] })
          .then(async (result) => {
            if (activeTurn.interruptRequested) await activeTurn.cancelSettled
            for (const output of aggregator.flushAndDrain()) pending.push(output)
            const permissionFailure = this.takePermissionFailure()
            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (permissionFailure) {
              pending.push(errorOutput(permissionFailure.message))
              await this.failForPermissionRequest(permissionFailure, activeTurn.interruptRequested)
            } else if (
              activeTurn.interruptRequested &&
              activeTurn.cancelConfirmed &&
              stopReason === 'cancelled'
            ) {
              for (const output of aggregator.finalizeInterrupted()) pending.push(output)
              pending.push(messageOutput(toSDKMessage({ type: 'interrupted' })))
              activeTurn.interruptionCompleted = true
            } else if (activeTurn.interruptRequested) {
              // interrupt() owns the fail-closed terminal for rejected, timed out,
              // or non-cancelled prompt settlement.
            } else if (stopReason === 'end_turn' && aggregator.hasAssistantText()) {
              pending.push(
                messageOutput(
                  toSDKMessage({
                    type: 'result',
                    status: 'success',
                    text: 'Turn completed',
                    usage: turnUsage,
                  }),
                ),
              )
            } else if (stopReason === 'end_turn') {
              pending.push(errorOutput('DeepSeek Harness 未返回回答', turnUsage))
            } else {
              pending.push(errorOutput(stopReason ?? 'unknown stop reason', turnUsage))
            }
            completed = true
          })
          .catch(async (error) => {
            if (activeTurn.interruptRequested) await activeTurn.cancelSettled
            for (const output of aggregator.flushAndDrain()) pending.push(output)
            const permissionFailure = this.takePermissionFailure()
            if (permissionFailure) {
              pending.push(errorOutput(permissionFailure.message))
              await this.failForPermissionRequest(permissionFailure, activeTurn.interruptRequested)
            } else if (!activeTurn.interruptRequested) {
              pending.push(errorOutput(error instanceof Error ? error.message : String(error)))
            }
            completed = true
          })
          .finally(() => activeTurn.resolveSettled())

        while (this.status === 'turn-running') {
          for (const output of aggregator.takeReady()) pending.push(output)
          while (pending.length > 0) yield pending.shift()!
          if (completed) break
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        if (activeTurn.interruptRequested && !completed) {
          try {
            await withDeepSeekHarnessTimeout(
              activeTurn.settled,
              'interrupted session/prompt shutdown',
              DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS,
            )
          } catch (error) {
            if (!(error instanceof DeepSeekHarnessRequestTimeoutError)) throw error
          }
        }
        for (const output of aggregator.flushAndDrain()) yield output
        while (pending.length > 0) yield pending.shift()!
        if (this.status === 'turn-running') this.status = 'idle'
        if (this.activeTurn === activeTurn) this.activeTurn = null
      }

      if (this.status === 'dead' && !this.closeRequested) {
        const terminated = toSDKMessage({ type: 'terminated', reason: 'process_died' })
        yield { raw: terminated, normalized: [terminated], rawContentType: 'error' }
        throw (
          this.interruptFailure ??
          this.runtimeFailure ??
          new Error('DeepSeek Harness ACP process terminated unexpectedly')
        )
      }
    } finally {
      this.proc.off('exit', onProcessEnd)
      this.proc.off('error', onProcessEnd)
      this.conn.signal.removeEventListener('abort', onProcessEnd)
      if (!this.closeRequested) await this.cleanup()
    }
  }

  async interrupt(): Promise<void> {
    const activeTurn = this.activeTurn
    if (this.status !== 'turn-running' || !activeTurn) return
    activeTurn.interruptRequested = true
    let cancelConfirmed = false
    try {
      await withDeepSeekHarnessTimeout(
        this.conn.cancel({ sessionId: this.runtimeSessionId }),
        'session/cancel',
      )
      activeTurn.cancelConfirmed = true
      cancelConfirmed = true
      activeTurn.resolveCancelSettled()
      await withDeepSeekHarnessTimeout(
        activeTurn.settled,
        'session/prompt cancellation',
        DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS,
      )
      if (!activeTurn.interruptionCompleted) {
        throw new Error('DeepSeek Harness prompt did not settle with stopReason=cancelled')
      }
    } catch (error) {
      if (!cancelConfirmed) activeTurn.resolveCancelSettled()
      const failure = this.interruptFailure ?? new RuntimeInterruptFailedError(error)
      this.interruptFailure = failure
      try {
        await this.cleanup()
      } catch (cleanupError) {
        throw new RuntimeInterruptFailedError(
          new AggregateError([error, cleanupError], 'DeepSeek Harness interrupt cleanup failed'),
        )
      }
      throw failure
    }
  }

  async close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.performClose()
    return this.closePromise
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    if (!this.usage || typeof this.usage.used !== 'number' || typeof this.usage.size !== 'number') {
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
        totalTokens: this.usage.used,
        maxTokens: this.usage.size,
        rawMaxTokens: this.usage.size,
        percentage: this.usage.size > 0 ? (this.usage.used / this.usage.size) * 100 : 0,
        source: 'deepseekharness.acp.usage_update',
      },
    }
  }

  private async performClose(): Promise<void> {
    if (this.status === 'dead') {
      await this.cleanup()
      return
    }
    this.closeRequested = true
    this.status = 'closing'
    this.#inputQueue.close()
    const errors: unknown[] = []
    try {
      await withDeepSeekHarnessTimeout(
        this.conn.closeSession({ sessionId: this.runtimeSessionId }),
        'session/close',
      )
    } catch (error) {
      errors.push(error)
    }
    try {
      await this.cleanup()
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors)
      else errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'DeepSeek Harness session close failed')
  }

  private cleanup(): Promise<void> {
    if (!this.cleanupPromise) this.cleanupPromise = this.performCleanup()
    return this.cleanupPromise
  }

  private async failForPermissionRequest(
    permissionFailure: Error,
    interruptRequested: boolean,
  ): Promise<void> {
    this.runtimeFailure = permissionFailure
    if (interruptRequested) {
      this.interruptFailure ??= new RuntimeInterruptFailedError(permissionFailure)
    }
    try {
      await this.cleanup()
    } catch (cleanupError) {
      this.runtimeFailure = new AggregateError(
        [permissionFailure, cleanupError],
        'DeepSeek Harness permission failure cleanup failed',
      )
    }
  }

  private async performCleanup(): Promise<void> {
    this.status = 'dead'
    this.#inputQueue.close()
    await terminateDeepSeekHarnessProcess(this.proc, DEEPSEEK_HARNESS_PROCESS_SIGNAL_GRACE_MS)
  }

  private currentDropReason(): 'session-closing' | 'session-dead' {
    return this.status === 'dead' ? 'session-dead' : 'session-closing'
  }
}

function messageOutput(
  message: ReturnType<typeof toSDKMessage>,
): import('../interface').RuntimeOutput {
  return { raw: message, normalized: [message], rawContentType: 'sdk_message' }
}

function errorOutput(text: string, usage?: unknown): import('../interface').RuntimeOutput {
  const message = toSDKMessage({ type: 'result', status: 'error', text, usage })
  return { raw: message, normalized: [message], rawContentType: 'error' }
}

function extractTextContent(message: SDKUserMessage): string {
  const envelope = (message as unknown as Record<string, unknown>).message as
    | Record<string, unknown>
    | undefined
  const content = envelope?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((block) =>
      block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('\n')
}
