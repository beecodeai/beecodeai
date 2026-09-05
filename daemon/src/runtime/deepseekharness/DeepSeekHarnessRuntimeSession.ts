import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import { InputInbox } from '../shared/input-inbox'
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
  readonly #inputQueue = new InputInbox<SDKUserMessage>()

  private status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private activeTurn: ActiveTurn | null = null
  private closeRequested = false
  private closePromise: Promise<void> | undefined
  private cleanupPromise: Promise<void> | undefined
  private interruptFailure: RuntimeInterruptFailedError | undefined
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
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as unknown as SDKUserMessage)
    if (!accepted) return { disposition: 'dropped', reason: this.currentDropReason() }
    return { disposition: 'started-turn' }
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
        const { value: userMessage, done } = await Promise.race([
          this.#inputQueue[Symbol.asyncIterator]().next(),
          shutdown.then(() => ({ value: undefined, done: true as const })),
        ])
        if (done) break
        const text = userMessage ? extractTextContent(userMessage) : ''
        if (!text) continue

        this.status = 'turn-running'
        let resolveSettled!: () => void
        const activeTurn: ActiveTurn = {
          interruptRequested: false,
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
          .then((result) => {
            for (const output of aggregator.flushAndDrain()) pending.push(output)
            const permissionFailure = this.takePermissionFailure()
            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (permissionFailure) {
              pending.push(errorOutput(permissionFailure.message))
            } else if (stopReason === 'cancelled' || activeTurn.interruptRequested) {
              for (const output of aggregator.finalizeInterrupted()) pending.push(output)
              pending.push(messageOutput(toSDKMessage({ type: 'interrupted' })))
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
          .catch((error) => {
            for (const output of aggregator.flushAndDrain()) pending.push(output)
            if (activeTurn.interruptRequested) {
              for (const output of aggregator.finalizeInterrupted()) pending.push(output)
              pending.push(messageOutput(toSDKMessage({ type: 'interrupted' })))
            } else {
              const permissionFailure = this.takePermissionFailure()
              pending.push(
                errorOutput(
                  permissionFailure?.message ??
                    (error instanceof Error ? error.message : String(error)),
                ),
              )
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
          this.interruptFailure ?? new Error('DeepSeek Harness ACP process terminated unexpectedly')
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
    try {
      await withDeepSeekHarnessTimeout(
        this.conn.cancel({ sessionId: this.runtimeSessionId }),
        'session/cancel',
      )
      await withDeepSeekHarnessTimeout(
        activeTurn.settled,
        'session/prompt cancellation',
        DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS,
      )
    } catch (error) {
      const failure = new RuntimeInterruptFailedError(error)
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
