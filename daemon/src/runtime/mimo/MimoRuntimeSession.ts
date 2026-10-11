import type { OpencodeClient } from '@opencode-ai/sdk'
import type { RuntimeContextUsageResult } from '../interface'
import { convertPart } from '../shared/opencode-v1-converter'
import { OpencodeV1UsageTracker } from '../shared/opencode-v1-usage'
import { describeRuntimeError } from '../shared/runtime-error'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'

/**
 * MiMo Code Runtime Session — MiMo 自持的 V1 turn-oriented 实现。
 *
 * 与 OpenCode 的 session 实现互不引用：MiMo 走自己的 V1 事件泵与 turn 状态机，
 * 复用通用基类 TurnOrientedSession（codex/kimicode/opencode/codebuddy 等共用的
 * 运行时框架）与 shared 的 V1 Part 转换。
 *
 * steer：MiMo 服务端 V1 prompt_async 在 busy 时立即受理，把新输入在下一步以
 * system-reminder 注入当前 run；因此 turn-running 时直接 promptAsync 即为真 steer，
 * 不排队、不起新 turn。
 */

interface MimoModel {
  providerID: string
  modelID: string
}

export interface MimoRuntimeSessionInit {
  sessionId: number
  opencodeSessionId: string
  client: OpencodeClient
  model?: MimoModel
  /** 模型名 [1m]/[128k] 后缀解析出的窗口；未知时不传。 */
  contextWindow?: number
  serverInstance?: {
    close(): void
    onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void
  } | null
}

export class MimoRuntimeSession extends TurnOrientedSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  readonly opencodeSessionId: string

  get opencodeClient(): OpencodeClient {
    return this.client
  }

  private readonly client: OpencodeClient
  private readonly model?: MimoModel
  private readonly usage: OpencodeV1UsageTracker
  private readonly serverInstance?: MimoRuntimeSessionInit['serverInstance']
  private readonly sseAborter = new AbortController()
  private readonly subscription: Promise<AsyncGenerator<unknown>>
  private readonly ssePump: Promise<void>
  private removeServerExitListener: (() => void) | null = null
  private serverExitedUnexpectedly = false
  private interruptRequested = false
  private messageError: string | null = null
  private receivedPart = false
  /** message.updated / session.error 已确认本轮是供应商内容审查。 */
  private contentFilter = false
  /** 本 turn 是否已重试过（按 turn 重置，最多 1 次）。 */
  private contentFilterRetried = false
  /** 已重试、但失败尝试的收尾 session.idle 还没到；用于吞掉这条陈旧 idle。 */
  private contentFilterRetryIdlePending = false
  /** 本 turn 已开始的模型 step（step-start part id 去重）；>1 表示已有工具/多步工作，不重试。 */
  private turnStepPartIds = new Set<string>()
  /** 本 turn 是否收到过 steer；有 steer 时重试会丢指令，不重试。 */
  private steerRequested = false
  /** 本 turn 的初始输入，用于重试（launchTurn 时记录）。 */
  private currentTurnText: string | null = null

  constructor(init: MimoRuntimeSessionInit) {
    super()
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.opencodeSessionId
    this.opencodeSessionId = init.opencodeSessionId
    this.client = init.client
    this.model = init.model
    this.usage = new OpencodeV1UsageTracker({
      runtime: 'mimocode',
      ...(init.contextWindow !== undefined ? { contextWindow: init.contextWindow } : {}),
    })
    this.serverInstance = init.serverInstance
    this.removeServerExitListener =
      this.serverInstance?.onExit?.((code, signal) =>
        this.handleUnexpectedServerExit(code, signal),
      ) ?? null

    this.subscription = this.client.event
      .subscribe({ signal: this.sseAborter.signal })
      .then(({ stream }) => stream as AsyncGenerator<unknown>)
    this.ssePump = this.subscription
      .then((stream) => this.consumeEvents(stream))
      .catch((error) => this.handleSseFailure(error))
  }

  async ready(): Promise<void> {
    await this.subscription
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    return this.usage.getContextUsage()
  }

  protected async launchTurn(text: string): Promise<void> {
    this.resetTurnState()
    this.currentTurnText = text
    await this.sendPrompt(text)
  }

  protected async steer(text: string): Promise<boolean> {
    this.steerRequested = true
    await this.sendPrompt(text)
    return true
  }

  protected async doInterrupt(): Promise<void> {
    this.interruptRequested = true
    try {
      await this.client.session.abort({
        path: { id: this.opencodeSessionId },
        throwOnError: true,
      })
    } catch (error) {
      this.interruptRequested = false
      throw error
    }
  }

  protected override propagateCloseErrors(): boolean {
    return true
  }

  protected async doClose(): Promise<void> {
    const errors: unknown[] = []
    this.removeServerExitListener?.()
    this.removeServerExitListener = null
    this.sseAborter.abort()

    try {
      this.serverInstance?.close()
    } catch (error) {
      errors.push(error)
    }

    if (!this.serverExitedUnexpectedly) {
      try {
        await waitForPump(this.ssePump)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'MiMo V1 close cleanup failed')
  }

  private async sendPrompt(text: string): Promise<void> {
    await this.client.session.promptAsync({
      path: { id: this.opencodeSessionId },
      body: {
        ...(this.model ? { model: this.model } : {}),
        parts: [{ type: 'text', text }],
      },
      throwOnError: true,
    })
  }

  private resetTurnState(): void {
    this.messageError = null
    this.receivedPart = false
    this.contentFilter = false
    this.contentFilterRetried = false
    this.contentFilterRetryIdlePending = false
    this.turnStepPartIds.clear()
    this.steerRequested = false
  }

  private async consumeEvents(stream: AsyncGenerator<unknown>): Promise<void> {
    for await (const raw of stream) {
      if (this.sseAborter.signal.aborted) return
      const event = asEvent(raw)
      if (!event) continue
      const sessionID = event.properties?.sessionID
      if (sessionID !== this.opencodeSessionId) continue
      this.consumeSessionEvent(event)
      if (this.status === 'dead') return
    }
    if (!this.sseAborter.signal.aborted && this.status !== 'dead') {
      throw new Error('MiMo V1 event stream closed unexpectedly')
    }
  }

  private consumeSessionEvent(event: MimoEvent): void {
    if (event.type === 'message.part.updated') {
      this.receivedPart = true
      // 有真实产出，之后到来的 idle 属于重试本身，不再吞
      this.contentFilterRetryIdlePending = false
      const part = event.properties?.part as { id?: unknown; type?: unknown } | undefined
      if (part?.type === 'step-start' && typeof part.id === 'string') {
        this.turnStepPartIds.add(part.id)
      }
      const messages = convertPart(event.properties?.part).map((message) => toSDKMessage(message))
      this.pushOutput({ raw: event, normalized: messages, rawContentType: 'durable_event' })
      return
    }
    if (event.type === 'message.updated') {
      this.messageError = extractMessageError(event.properties?.info) ?? this.messageError
      if (isContentFilterError(readEventError(event.properties?.info))) this.contentFilter = true
      this.usage.observe(event.properties?.info)
      this.pushRaw(event)
      return
    }
    if (event.type === 'session.idle') {
      this.finishTurn(event)
      return
    }
    if (event.type === 'session.error') {
      this.finishError(event)
      return
    }
    this.pushRaw(event)
  }

  private finishTurn(event: MimoEvent): void {
    if (this.status !== 'turn-running') {
      this.pushRaw(event)
      return
    }
    // 供应商拦截后紧跟的收尾 idle：属于被拦的那次尝试，不能当作正常收尾
    if (this.contentFilterRetryIdlePending) {
      this.pushRaw(event)
      return
    }
    if (this.interruptRequested) {
      this.pushInterrupt(event)
      return
    }
    // 兜底：message.updated 已报 ContentFilterError 但没等到 session.error
    if (this.contentFilter) {
      this.handleContentFilter(event)
      return
    }
    const result =
      this.messageError && !this.receivedPart
        ? { type: 'result' as const, status: 'error' as const, text: this.messageError }
        : { type: 'result' as const, status: 'success' as const, text: 'Turn completed' }
    this.pushOutput({
      raw: event,
      normalized: [toSDKMessage(result)],
      rawContentType: 'durable_event',
    })
    this.markTurnEnded()
  }

  private finishError(event: MimoEvent): void {
    if (this.interruptRequested) {
      this.pushInterrupt(event)
      return
    }
    if (this.contentFilter || isContentFilterError(event.properties?.error)) {
      this.handleContentFilter(event)
      return
    }
    // 错误透传：优先 turn 内已捕获的 message，其次序列化 session.error 的 error
    // 对象（实测可能只有 {name}），保证不产出无信息兜底文案。
    const message =
      this.messageError ??
      describeRuntimeError(event.properties?.error) ??
      `MiMo session error: ${JSON.stringify(event.properties ?? {})}`
    this.pushOutput({
      raw: event,
      normalized: [toSDKMessage({ type: 'result', status: 'error', text: message })],
      rawContentType: 'durable_event',
    })
    this.markDead(new Error(message))
  }

  /**
   * 供应商内容审查拦截（ContentFilterError）：这是「这一轮失败」，不是「会话坏了」。
   * MiMo 会话被拦后仍可继续，因此不再 markDead。
   * 仅当拦截发生在本轮第一个模型 step、且本轮没有 steer 时自动重试 1 次（不会重复已做工作）；
   * 否则直接结束本轮并给可读中文错误，会话保持可用。
   */
  private handleContentFilter(event: MimoEvent): void {
    const retryText = this.currentTurnText
    const canRetry =
      !this.contentFilterRetried &&
      retryText !== null &&
      this.turnStepPartIds.size <= 1 &&
      !this.steerRequested
    if (canRetry && retryText !== null) {
      this.contentFilterRetried = true
      this.contentFilterRetryIdlePending = true
      this.contentFilter = false
      this.messageError = null
      this.receivedPart = false
      this.pushOutput({
        raw: event,
        normalized: [
          toSDKMessage({
            type: 'system',
            subtype: 'notification',
            data: {
              message: '本轮输出被模型内容安全策略拦截，正在自动重试一次…',
              key: 'content_filter_retry',
            },
          }),
        ],
        rawContentType: 'durable_event',
      })
      void this.sendPrompt(retryText).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.pushOutput({
          raw: { error: message },
          normalized: [
            toSDKMessage({
              type: 'result',
              status: 'error',
              text: `重试请求发送失败：${message}`,
            }),
          ],
          rawContentType: 'error',
        })
        this.markDead(new Error(`MiMo content-filter retry dispatch failed: ${message}`))
      })
      return
    }
    this.contentFilter = false
    this.contentFilterRetryIdlePending = false
    // 按 contentFilterRetried 区分文案：未重试时不得声称「已重试」。
    const noRetryReason =
      this.turnStepPartIds.size > 1
        ? '为避免重复执行本轮已完成的工作'
        : this.steerRequested
          ? '本轮已收到新的输入'
          : '本轮没有可重发的输入'
    const text = this.contentFilterRetried
      ? '本轮被模型内容安全策略拦截，自动重试后仍未通过。可再次发送，或为该智能体更换模型。'
      : `本轮被模型内容安全策略拦截；${noRetryReason}，未自动重试。可再次发送，或为该智能体更换模型。`
    this.pushOutput({
      raw: event,
      normalized: [toSDKMessage({ type: 'result', status: 'error', text })],
      rawContentType: 'durable_event',
    })
    this.markTurnEnded()
  }

  private pushInterrupt(event: MimoEvent): void {
    this.interruptRequested = false
    this.pushOutput({
      raw: event,
      normalized: [toSDKMessage({ type: 'interrupted' })],
      rawContentType: 'durable_event',
    })
    this.markTurnEnded()
  }

  private pushRaw(event: MimoEvent): void {
    this.pushOutput({ raw: event, normalized: [], rawContentType: 'durable_event' })
  }

  private handleUnexpectedServerExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.status === 'closing' || this.status === 'dead') return
    const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
    const error = new Error(`MiMo server exited unexpectedly (${detail})`)
    this.serverExitedUnexpectedly = true
    this.pushOutput({
      raw: { error: error.message, code, signal },
      normalized: [toSDKMessage({ type: 'result', status: 'error', text: error.message })],
      rawContentType: 'error',
    })
    this.markDead(error)
  }

  private handleSseFailure(error: unknown): void {
    if (this.sseAborter.signal.aborted || this.status === 'dead') return
    const message = error instanceof Error ? error.message : String(error)
    this.pushOutput({
      raw: { error: message },
      normalized: [
        toSDKMessage({ type: 'result', status: 'error', text: `SSE connection error: ${message}` }),
      ],
      rawContentType: 'error',
    })
    this.markDead(new Error(`SSE connection error: ${message}`))
  }
}

interface MimoEvent {
  type: string
  properties?: {
    sessionID?: string
    part?: unknown
    info?: unknown
    error?: { message?: string }
  }
}

function asEvent(raw: unknown): MimoEvent | null {
  if (!raw || typeof raw !== 'object' || typeof (raw as { type?: unknown }).type !== 'string') {
    return null
  }
  return raw as MimoEvent
}

function extractMessageError(info: unknown): string | null {
  if (!info || typeof info !== 'object') return null
  const error = (info as { error?: unknown }).error
  if (!error || typeof error !== 'object') return null
  const data = (error as { data?: unknown }).data
  const message =
    data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string'
      ? (data as { message: string }).message
      : typeof (error as { name?: unknown }).name === 'string'
        ? (error as { name: string }).name
        : null
  if (!message) return null
  const metadata =
    data && typeof data === 'object' ? (data as { metadata?: unknown }).metadata : undefined
  const url =
    metadata && typeof metadata === 'object' ? (metadata as { url?: unknown }).url : undefined
  return typeof url === 'string' ? `${message} (${url})` : message
}

async function waitForPump(pump: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pump,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('MiMo V1 SSE pump close timed out')), 5_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function isContentFilterError(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    (raw as { name?: unknown }).name === 'ContentFilterError'
  )
}

function readEventError(info: unknown): unknown {
  return info !== null && typeof info === 'object' ? (info as { error?: unknown }).error : undefined
}
