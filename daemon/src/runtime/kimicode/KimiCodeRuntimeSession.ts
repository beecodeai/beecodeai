import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import { InputInbox, type QueuedInput } from '../shared/input-inbox'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'
import { KimiChunkAggregator } from './chunk-aggregator'
import type { KimiSessionUpdateHandler } from './client-connection'
import {
  KIMI_INTERRUPT_SETTLE_TIMEOUT_MS,
  KIMI_PROCESS_SIGNAL_GRACE_MS,
  KimiRequestTimeoutError,
  terminateKimiProcess,
  withKimiTimeout,
} from './process-cleanup'

export interface KimiSessionInit {
  sessionId: number
  runtimeSessionId: string
  extSessionId: string
  conn: ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: KimiSessionUpdateHandler): void
  systemPrompt?: string
}

const KIMI_TRAILING_UPDATE_GRACE_MS = 20

interface ActiveTurn {
  interruptRequested: boolean
  settled: Promise<void>
  resolveSettled(): void
}

export class KimiCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly onUpdateConnection: (handler: KimiSessionUpdateHandler) => void
  private readonly systemPrompt?: string
  readonly #inputQueue = new InputInbox<QueuedInput<SDKUserMessage>>()

  private status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private activeTurn: ActiveTurn | null = null
  private systemPromptInjected = false
  private closeRequested = false
  private closePromise: Promise<void> | undefined
  private cleanupPromise: Promise<void> | undefined
  private usage: { used?: number; size?: number } | undefined

  constructor(init: KimiSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.extSessionId = init.extSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.onUpdateConnection = init.onUpdate
    this.systemPrompt = init.systemPrompt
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
        const { value: userMessage, done } = await Promise.race([
          this.#inputQueue[Symbol.asyncIterator]().next(),
          shutdown.then(() => ({ value: undefined, done: true as const })),
        ])
        if (done) break
        if (!userMessage) continue
        const text = extractTextContent(userMessage.message)
        if (!text) continue

        this.status = 'turn-running'
        yield turnStartedOutput()
        yield inputConsumedOutput(userMessage.inputId)
        let resolveSettled!: () => void
        const activeTurn: ActiveTurn = {
          interruptRequested: false,
          settled: new Promise<void>((resolve) => {
            resolveSettled = resolve
          }),
          resolveSettled: () => resolveSettled(),
        }
        this.activeTurn = activeTurn
        const aggregator = new KimiChunkAggregator()
        const pending: import('../interface').RuntimeOutput[] = []
        let turnUsage: { used?: number; size?: number } | undefined
        let completed = false
        const handleUpdate: KimiSessionUpdateHandler = (update) => {
          aggregator.put(update)
          if (update.sessionUpdate === 'usage_update') {
            turnUsage = {
              ...(typeof update.used === 'number' ? { used: update.used } : {}),
              ...(typeof update.size === 'number' ? { size: update.size } : {}),
            }
            this.usage = turnUsage
          }
        }
        this.onUpdateConnection(handleUpdate)
        const promptText = this.withSystemPrompt(text)

        this.conn
          .prompt({ sessionId: this.extSessionId, prompt: [{ type: 'text', text: promptText }] })
          .then(async (result) => {
            await waitForTrailingKimiUpdates()
            for (const output of aggregator.flushAndDrain()) pending.push(output)
            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (stopReason === 'cancelled' || activeTurn.interruptRequested) {
              for (const output of aggregator.finalizeInterrupted()) pending.push(output)
              const msg = toSDKMessage({ type: 'interrupted' })
              pending.push({ raw: msg, normalized: [msg], rawContentType: 'sdk_message' })
            } else if (stopReason === 'end_turn' && aggregator.hasAssistantText()) {
              const msg = toSDKMessage({
                type: 'result',
                status: 'success',
                text: 'Turn completed',
                usage: turnUsage,
              })
              pending.push({ raw: msg, normalized: [msg], rawContentType: 'sdk_message' })
            } else if (stopReason === 'end_turn') {
              const msg = toSDKMessage({
                type: 'result',
                status: 'error',
                text: 'Kimi 未返回回答',
                usage: turnUsage,
              })
              pending.push({
                raw: msg,
                normalized: [msg],
                rawContentType: 'error',
              })
            } else {
              const message = stopReason ?? 'unknown stop reason'
              const msg = toSDKMessage({ type: 'result', status: 'error', text: message })
              pending.push({ raw: msg, normalized: [msg], rawContentType: 'error' })
            }
            completed = true
          })
          .catch(async (error) => {
            await waitForTrailingKimiUpdates()
            for (const output of aggregator.flushAndDrain()) pending.push(output)
            if (activeTurn.interruptRequested) {
              for (const output of aggregator.finalizeInterrupted()) pending.push(output)
              const msg = toSDKMessage({ type: 'interrupted' })
              pending.push({ raw: msg, normalized: [msg], rawContentType: 'sdk_message' })
            } else {
              const message = error instanceof Error ? error.message : String(error)
              const msg = toSDKMessage({ type: 'result', status: 'error', text: message })
              pending.push({ raw: msg, normalized: [msg], rawContentType: 'error' })
            }
            completed = true
          })
          .finally(() => activeTurn.resolveSettled())

        while (this.status === 'turn-running') {
          for (const output of aggregator.takeReady()) pending.push(output)
          while (pending.length > 0) {
            yield pending.shift()!
          }
          if (completed) break
          await new Promise((resolve) => setTimeout(resolve, 20))
        }

        if (activeTurn.interruptRequested && !completed) {
          try {
            await withKimiTimeout(
              activeTurn.settled,
              'interrupted session/prompt shutdown',
              KIMI_INTERRUPT_SETTLE_TIMEOUT_MS,
            )
          } catch (error) {
            if (!(error instanceof KimiRequestTimeoutError)) throw error
          }
        }
        for (const output of aggregator.flushAndDrain()) {
          yield output
        }
        while (pending.length > 0) {
          yield pending.shift()!
        }
        if (this.status === 'turn-running') this.status = 'idle'
        if (this.activeTurn === activeTurn) this.activeTurn = null
      }

      if (this.status === 'dead' && !this.closeRequested) {
        const terminated = toSDKMessage({ type: 'terminated', reason: 'process_died' })
        yield { raw: terminated, normalized: [terminated], rawContentType: 'error' }
        throw new Error('Kimi ACP process terminated unexpectedly')
      }
    } finally {
      this.proc.off('exit', onProcessEnd)
      this.proc.off('error', onProcessEnd)
      if (!this.closeRequested) await this.cleanup()
    }
  }

  async interrupt(): Promise<InterruptOutcome> {
    const activeTurn = this.activeTurn
    if (this.status !== 'turn-running' || !activeTurn) return { settled: true }
    activeTurn.interruptRequested = true
    try {
      await withKimiTimeout(this.conn.cancel({ sessionId: this.extSessionId }), 'session/cancel')
    } catch (error) {
      activeTurn.interruptRequested = false
      if (!(error instanceof KimiRequestTimeoutError)) throw error
      try {
        await this.cleanup()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Kimi cancel timed out and cleanup failed')
      }
      throw error
    }
    try {
      await withKimiTimeout(
        activeTurn.settled,
        'session/prompt cancellation',
        KIMI_INTERRUPT_SETTLE_TIMEOUT_MS,
      )
    } catch (error) {
      if (!(error instanceof KimiRequestTimeoutError)) throw error
      try {
        await this.cleanup()
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Kimi prompt cancellation timed out and cleanup failed',
        )
      }
      throw error
    }
    return { settled: true }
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
        message: '无法获取 Kimi Code 上下文窗口状态。',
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
        source: 'kimicode.acp.usage_update',
      },
    }
  }

  private withSystemPrompt(text: string): string {
    if (this.systemPromptInjected || !this.systemPrompt) return text
    this.systemPromptInjected = true
    return `<system>\n${this.systemPrompt}\n</system>\n\n${text}`
  }

  private async performClose(): Promise<void> {
    if (this.status === 'dead') {
      await this.cleanup()
      return
    }
    this.closeRequested = true
    this.status = 'closing'
    this.#inputQueue.close()
    await this.cleanup()
  }

  private cleanup(): Promise<void> {
    if (!this.cleanupPromise) this.cleanupPromise = this.performCleanup()
    return this.cleanupPromise
  }

  private async performCleanup(): Promise<void> {
    this.status = 'dead'
    this.#inputQueue.close()
    await terminateKimiProcess(this.proc, KIMI_PROCESS_SIGNAL_GRACE_MS)
  }

  private currentDropReason(): 'session-closing' | 'session-dead' {
    return this.status === 'dead' ? 'session-dead' : 'session-closing'
  }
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

function waitForTrailingKimiUpdates(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, KIMI_TRAILING_UPDATE_GRACE_MS))
}
