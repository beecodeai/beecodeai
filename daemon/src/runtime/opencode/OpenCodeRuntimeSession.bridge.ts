/**
 * OpenCodeRuntimeSession legacy bridge — MiMo/Kilo 用
 *
 * 保留原 V1 实现：InputInbox + for-await + v1 promptAsync + v1 SSE events。
 * 仅 MiMo/Kilo 使用；opencode 已迁移到纯 V2（OpenCodeRuntimeSession extends TurnOrientedSession）。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { OpencodeClient } from '@opencode-ai/sdk'
import type { AgentContext } from '../../services/system-prompt'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'
import { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { convertPart } from './converter'

function wo(raw: unknown, msg: SDKMessage): import('../interface').RuntimeOutput {
  return { raw, normalized: [msg], rawContentType: 'durable_event' }
}

export interface LegacySessionInit {
  sessionId: string
  opencodeSessionId: string
  client: OpencodeClient
  agentName?: string
  modelConfig?: { providerID: string; modelID: string }
  agentContext?: AgentContext
  serverInstance?: { close(): void } | null
}

export class OpenCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  readonly runtimeSessionId: string
  readonly opencodeSessionId: string
  get opencodeClient(): OpencodeClient {
    return this.client
  }
  private readonly client: OpencodeClient
  private readonly agentName?: string
  private readonly modelConfig?: { providerID: string; modelID: string }
  private readonly systemPrompt?: string
  private readonly serverInstance?: { close(): void } | null
  readonly #inputQueue = new InputInbox<SDKUserMessage>()

  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _currentStream: AsyncGenerator<unknown> | null = null
  private _interrupted = false

  constructor(init: LegacySessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.opencodeSessionId
    this.opencodeSessionId = init.opencodeSessionId
    this.client = init.client
    this.agentName = init.agentName
    this.modelConfig = init.modelConfig
    this.systemPrompt = init.agentContext ? buildSystemPrompt(init.agentContext) : undefined
    this.serverInstance = init.serverInstance
  }

  get status(): SessionStatus {
    return this._status
  }
  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    await this.#inputQueue.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as unknown as SDKUserMessage)
    return { disposition: 'started-turn' }
  }

  async *messages(): AsyncGenerator<import('../interface').RuntimeOutput> {
    try {
      for await (const userMsg of this.#inputQueue) {
        const text = extractTextContent(userMsg)
        if (!text) continue
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()

        const { stream } = await this.client.event.subscribe()
        this._currentStream = stream as AsyncGenerator<unknown>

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
          for await (const event of stream) {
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
                const errMsg =
                  messageError || (props?.error as { message?: string })?.message || 'Session error'
                console.error(`[opencode-runtime] session ${this.sessionId} error: ${errMsg}`)
                if (!hasResult) {
                  yield wo(e, toSDKMessage({ type: 'result', status: 'error', text: errMsg }))
                  hasResult = true
                }
                this._status = 'dead'
                break
              }
              case 'session.idle': {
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
            }
            if (hasResult) break
          }
        } catch (err) {
          if (!hasResult) {
            if (this._interrupted) {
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
    } finally {
      this.#inputQueue.close()
      if (this.serverInstance) {
        try {
          this.serverInstance.close()
        } catch {
          /* ignore */
        }
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true
    try {
      await this.client.session.abort({ path: { id: this.opencodeSessionId } })
    } catch {
      /* ignore */
    }
    if (this._currentStream) {
      try {
        await this._currentStream.return(undefined)
      } catch {
        /* ignore */
      }
      this._currentStream = null
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    this.#inputQueue.close()
    if (this._currentStream) {
      try {
        await this._currentStream.return(undefined)
      } catch {
        /* ignore */
      }
      this._currentStream = null
    }
    if (this.serverInstance) {
      try {
        this.serverInstance.close()
      } catch {
        /* ignore */
      }
    }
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
