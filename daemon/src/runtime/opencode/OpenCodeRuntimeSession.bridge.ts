/**
 * OpenCodeRuntimeSession legacy bridge — MiMo/Kilo 用
 *
 * 保留 MiMo 的旧 V1 实现：InputInbox + for-await + v1 promptAsync + v1 SSE events。
 * OpenCode 使用独立的标准 V1 TurnOrientedSession 实现，不经过此 bridge。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { OpencodeClient } from '@opencode-ai/sdk'
import type { AgentContext } from '../../services/system-prompt'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'
import { InputInbox, type QueuedInput } from '../shared/input-inbox'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'
import { convertPart } from './converter'

function wo(raw: unknown, msg: SDKMessage): import('../interface').RuntimeOutput {
  return { raw, normalized: [msg], rawContentType: 'durable_event' }
}

export interface LegacySessionInit {
  sessionId: number
  opencodeSessionId: string
  client: OpencodeClient
  agentName?: string
  modelConfig?: { providerID: string; modelID: string }
  agentContext?: AgentContext
  systemPrompt?: string
  serverInstance?: {
    close(): void
    onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void
  } | null
}

export class OpenCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  readonly opencodeSessionId: string
  get opencodeClient(): OpencodeClient {
    return this.client
  }
  private readonly client: OpencodeClient
  private readonly agentName?: string
  private readonly modelConfig?: { providerID: string; modelID: string }
  private readonly systemPrompt?: string
  private readonly serverInstance?: LegacySessionInit['serverInstance']
  readonly #inputQueue = new InputInbox<QueuedInput<SDKUserMessage>>()

  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _currentStream: AsyncGenerator<unknown> | null = null
  private _interrupted = false
  private _closing = false
  private _closePromise: Promise<void> | null = null
  private _removeServerExitListener: (() => void) | null = null
  private _serverExitError: Error | null = null
  private _serverExitOutputEmitted = false
  private readonly _serverExitFailure: Promise<never>
  private _rejectServerExit!: (error: Error) => void
  private _stopCurrentStream: ((error: Error) => void) | null = null
  private _resolveInterruptObserved: (() => void) | null = null
  private readonly _closingStreamError = new Error('MiMo session closing')
  private _deathError: Error | null = null

  constructor(init: LegacySessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.opencodeSessionId
    this.opencodeSessionId = init.opencodeSessionId
    this.client = init.client
    this.agentName = init.agentName
    this.modelConfig = init.modelConfig
    this.systemPrompt = init.systemPrompt ?? (init.agentContext ? buildSystemPrompt() : undefined)
    this.serverInstance = init.serverInstance
    this._serverExitFailure = new Promise<never>((_resolve, reject) => {
      this._rejectServerExit = reject
    })
    void this._serverExitFailure.catch(() => undefined)
    this._removeServerExitListener =
      this.serverInstance?.onExit?.((code, signal) => {
        this.handleUnexpectedServerExit(code, signal)
      }) ?? null
  }

  get status(): SessionStatus {
    return this._status
  }
  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._closing || this._status === 'dead') {
      return {
        disposition: 'dropped',
        reason: this._status === 'dead' ? 'session-dead' : 'session-closing',
      }
    }
    await this.#inputQueue.push({
      inputId: input.inputId,
      message: {
        type: 'user',
        message: { role: 'user', content: input.text },
        parent_tool_use_id: null,
      } as unknown as SDKUserMessage,
    })
    // 输入只是入队；真正开始 turn 的位置在 messages() 取队处，那里产 TurnStarted + InputConsumed。
    return { disposition: 'accepted' }
  }

  async *messages(): AsyncGenerator<import('../interface').RuntimeOutput> {
    try {
      for await (const queued of this.#inputQueue) {
        if (this._serverExitError) {
          yield this.serverExitOutput()
          throw this._serverExitError
        }
        const text = extractTextContent(queued.message)
        if (!text) continue
        this._status = 'turn-running'
        yield turnStartedOutput()
        yield inputConsumedOutput(queued.inputId)
        this._lastTurnAt = Date.now()

        const { stream } = await this.client.event.subscribe()
        this._currentStream = stream as AsyncGenerator<unknown>
        let rejectStreamStop!: (error: Error) => void
        const streamStop = new Promise<never>((_resolve, reject) => {
          rejectStreamStop = reject
        })
        void streamStop.catch(() => undefined)
        this._stopCurrentStream = rejectStreamStop

        const promptBody: Record<string, unknown> = { parts: [{ type: 'text', text }] }
        if (this.agentName) promptBody.agent = this.agentName
        if (this.modelConfig) promptBody.model = this.modelConfig
        if (this.systemPrompt) promptBody.system = this.systemPrompt

        await this.client.session.promptAsync({
          path: { id: this.opencodeSessionId },
          body: promptBody as never,
        })

        const pendingParts = new Map<string, { type: 'text' | 'thinking'; content: string }>()
        let hasResult = false
        let messageError: string | null = null
        let hasReceivedParts = false

        try {
          while (true) {
            const next = await Promise.race([
              this._currentStream.next(),
              this._serverExitFailure,
              streamStop,
            ])
            if (next.done) break
            const event = next.value
            const e = event as { type?: string; properties?: Record<string, unknown> }
            if (!e.type) {
              // events without type: raw-only, don't skip
              yield { raw: e, normalized: [], rawContentType: 'durable_event' }
              continue
            }
            const props = e.properties as Record<string, unknown> | undefined
            const propSessionId = props?.sessionID as string | undefined
            if (propSessionId && propSessionId !== this.opencodeSessionId) {
              yield { raw: e, normalized: [], rawContentType: 'durable_event' }
              continue
            }

            switch (e.type) {
              case 'message.part.updated': {
                const part = props?.part as Record<string, unknown> | undefined
                if (part) {
                  hasReceivedParts = true
                  const partId = part.id as string
                  if (part.type === 'text') {
                    const t = part.text as string
                    if (t && !part.synthetic && !part.ignored)
                      pendingParts.set(partId, { type: 'text', content: t })
                  } else if (part.type === 'reasoning') {
                    const t = part.text as string
                    if (t) pendingParts.set(partId, { type: 'thinking', content: t })
                  }
                  const rms = convertPart(part)
                  if (rms.length === 0) {
                    // unhandled part type: raw-only
                    yield { raw: e, normalized: [], rawContentType: 'durable_event' }
                  }
                  for (const rm of rms) {
                    if (rm.type === 'text' || rm.type === 'thinking') pendingParts.delete(partId)
                    yield wo(e, toSDKMessage(rm))
                  }
                } else {
                  yield { raw: e, normalized: [], rawContentType: 'durable_event' }
                }
                break
              }
              case 'message.updated': {
                const msgInfo = props?.info as Record<string, unknown> | undefined
                if (msgInfo?.error) {
                  const errInfo = msgInfo.error as Record<string, unknown>
                  const errData = errInfo.data as Record<string, unknown> | undefined
                  const errMsg =
                    (errData?.message as string) || (errInfo.name as string) || 'Unknown error'
                  const metadata = errData?.metadata as Record<string, unknown> | undefined
                  const url = metadata?.url as string | undefined
                  messageError = url ? `${errMsg} (${url})` : errMsg
                }
                // store raw event for auditing
                yield { raw: e, normalized: [], rawContentType: 'durable_event' }
                break
              }
              case 'session.error': {
                if (this._interrupted) {
                  this.markInterruptObserved()
                  yield {
                    raw: { type: 'interrupted' },
                    normalized: [toSDKMessage({ type: 'interrupted' })],
                    rawContentType: 'durable_event',
                  }
                  hasResult = true
                  break
                }
                const errMsg =
                  messageError || (props?.error as { message?: string })?.message || 'Session error'
                console.error(`[opencode-runtime] session ${this.sessionId} error: ${errMsg}`)
                if (!hasResult) {
                  yield wo(e, toSDKMessage({ type: 'result', status: 'error', text: errMsg }))
                  hasResult = true
                }
                this._status = 'dead'
                this._deathError = new Error(errMsg)
                break
              }
              case 'session.idle': {
                if (this._interrupted) {
                  this.markInterruptObserved()
                  yield {
                    raw: { type: 'interrupted' },
                    normalized: [toSDKMessage({ type: 'interrupted' })],
                    rawContentType: 'durable_event',
                  }
                  hasResult = true
                  break
                }
                for (const [, p] of pendingParts)
                  yield wo(e, toSDKMessage({ type: p.type, content: p.content }))
                pendingParts.clear()
                if (!hasResult) {
                  yield wo(
                    e,
                    toSDKMessage(
                      messageError && !hasReceivedParts
                        ? { type: 'result', status: 'error', text: `模型调用失败: ${messageError}` }
                        : { type: 'result', status: 'success', text: 'Turn completed' },
                    ),
                  )
                  hasResult = true
                }
                break
              }
              case 'session.status':
                yield { raw: e, normalized: [], rawContentType: 'durable_event' }
                break
              default:
                yield { raw: e, normalized: [], rawContentType: 'durable_event' }
                break
            }
            if (hasResult) break
          }
        } catch (err) {
          if (err === this._serverExitError) {
            yield this.serverExitOutput()
            throw err
          }
          if (err === this._closingStreamError) return
          if (!hasResult) {
            if (this._interrupted) {
              this.markInterruptObserved()
              yield {
                raw: { type: 'interrupted' },
                normalized: [toSDKMessage({ type: 'interrupted' })],
                rawContentType: 'durable_event',
              }
              this._currentStream = null
              this._interrupted = false
              if (this._status === 'turn-running') this._status = 'idle'
              continue
            }
            yield {
              raw: {
                type: 'result_error',
                error: err instanceof Error ? err.message : String(err),
              },
              normalized: [
                toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: err instanceof Error ? err.message : String(err),
                }),
              ],
              rawContentType: 'durable_event',
            }
            this._status = 'dead'
            return
          }
        }
        this._currentStream = null
        this._stopCurrentStream = null
        if (this._deathError) {
          this.#inputQueue.close()
          throw this._deathError
        }
        if (!hasResult && this._interrupted) {
          yield {
            raw: { type: 'interrupted' },
            normalized: [toSDKMessage({ type: 'interrupted' })],
            rawContentType: 'durable_event',
          }
        }
        this._interrupted = false
        if (this._status === 'turn-running') this._status = 'idle'
      }
      if (this._serverExitError) {
        yield this.serverExitOutput()
        throw this._serverExitError
      }
    } finally {
      this.#inputQueue.close()
      this._currentStream = null
      this._stopCurrentStream = null
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true
    const interruptObserved = new Promise<void>((resolve) => {
      this._resolveInterruptObserved = resolve
    })
    const interruptedStream = this._currentStream
    try {
      await this.client.session.abort({ path: { id: this.opencodeSessionId } })
    } catch {
      /* ignore */
    }
    const observed = await waitForPromise(interruptObserved, 5_000)
    if (interruptedStream) {
      if (!observed && this._currentStream === interruptedStream) {
        this._stopCurrentStream?.(new Error('MiMo turn interrupted'))
      }
      try {
        await waitForStreamReturn(interruptedStream, 'MiMo V1 interrupt stream close timed out')
      } catch {
        /* ignore */
      }
      if (this._currentStream === interruptedStream) this._currentStream = null
    }
  }

  private markInterruptObserved(): void {
    this._resolveInterruptObserved?.()
    this._resolveInterruptObserved = null
  }

  async close(): Promise<void> {
    if (!this._closePromise) this._closePromise = this.performClose()
    return this._closePromise
  }

  private async performClose(): Promise<void> {
    this._closing = true
    if (this._status !== 'dead') this._status = 'closing'
    const errors: unknown[] = []
    this._removeServerExitListener?.()
    this._removeServerExitListener = null
    this.#inputQueue.close()
    const stream = this._currentStream
    if (stream) {
      this._stopCurrentStream?.(this._closingStreamError)
      try {
        await waitForStreamReturn(stream, 'MiMo V1 stream close timed out')
      } catch (error) {
        errors.push(error)
      }
      this._currentStream = null
      this._stopCurrentStream = null
    }
    if (this.serverInstance) {
      try {
        this.serverInstance.close()
      } catch (error) {
        errors.push(error)
      }
    }
    this._status = 'dead'
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'MiMo V1 close cleanup failed')
  }

  private handleUnexpectedServerExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._closing || this._status === 'closing' || this._serverExitError) return
    const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
    const error = new Error(`MiMo server exited unexpectedly (${detail})`)
    Object.assign(error, { code, signal })
    this._serverExitError = error
    this._status = 'dead'
    this.#inputQueue.close()
    this._rejectServerExit(error)
  }

  private serverExitOutput(): import('../interface').RuntimeOutput {
    if (this._serverExitOutputEmitted || !this._serverExitError) {
      throw this._serverExitError ?? new Error('MiMo server exited unexpectedly')
    }
    this._serverExitOutputEmitted = true
    const detail = this._serverExitError as Error & {
      code?: number | null
      signal?: NodeJS.Signals | null
    }
    return {
      raw: { error: detail.message, code: detail.code ?? null, signal: detail.signal ?? null },
      normalized: [
        toSDKMessage({ type: 'result', status: 'error', text: detail.message } as never),
      ],
      rawContentType: 'error',
    }
  }
}

async function waitForStreamReturn(
  stream: AsyncGenerator<unknown>,
  timeoutMessage: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      stream.return(undefined).then(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), 5_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitForPromise(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function extractTextContent(msg: SDKUserMessage): string {
  const content = (msg as unknown as Record<string, unknown>)?.message
  if (!content) return ''
  const msgContent = (content as Record<string, unknown>)?.content
  if (typeof msgContent === 'string') return msgContent
  if (!Array.isArray(msgContent)) return ''
  const parts: string[] = []
  for (const block of msgContent) {
    if (
      block &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block
    ) {
      parts.push(block.text as string)
    }
  }
  return parts.join('\n')
}
