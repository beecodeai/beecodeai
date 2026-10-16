import type { OpencodeClient } from '@opencode-ai/sdk'
import type { RuntimeContextUsageResult } from '../interface'
import {
  CONTENT_FILTER_CONTINUATION_PROMPT,
  isContentFilterInfo,
  isOpenCodeContentFilterError,
  readEventError,
  readMessageId,
} from '../shared/content-filter'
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
  /** 已产出 context_compaction 标记的 compaction part id，避免 upsert 重复。 */
  private readonly emittedCompactionPartIds = new Set<string>()
  /** message.updated / session.error 已确认本轮是供应商内容审查。 */
  private contentFilter = false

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
    await this.sendPrompt(text)
  }

  protected async steer(text: string): Promise<boolean> {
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
      // 有真实产出：此后到达的 idle 属于续跑本身，不再当作陈旧 idle 吞掉。
      this.contentFilterRecovery.clearPending()
      const part = event.properties?.part
      // CompactionPart 没有终态字段（不像 TextPart 有 time.end），而 message.part.updated
      // 是 upsert 语义；同一次压缩的 part 被多次更新时只能产一条标记。raw 仍忠实记录。
      const compactionPartId =
        part && typeof part === 'object' && (part as { type?: unknown }).type === 'compaction'
          ? (part as { id?: unknown }).id
          : undefined
      if (
        typeof compactionPartId === 'string' &&
        this.emittedCompactionPartIds.has(compactionPartId)
      ) {
        this.pushRaw(event)
        return
      }
      if (typeof compactionPartId === 'string') this.emittedCompactionPartIds.add(compactionPartId)
      const messages = convertPart(part).map((message) => toSDKMessage(message))
      this.pushOutput({ raw: event, normalized: messages, rawContentType: 'durable_event' })
      return
    }
    if (event.type === 'message.updated') {
      const info = event.properties?.info
      this.messageError = extractMessageError(info) ?? this.messageError
      const reported = this.contentFilterRecovery.observeMessage(
        readMessageId(info),
        isContentFilterInfo(info),
      )
      // 同一尝试的第二条拦截信号不重新武装，避免 idle→error 顺序被当成「第二次拦截」。
      if (reported && !this.contentFilterRecovery.isConsumed()) this.contentFilter = true
      this.usage.observe(info)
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
    // 陈旧 idle 必须在 status 判断之前吞：续跑轮可能已开始（status 又变 turn-running），
    // 否则它会冒充续跑轮的收尾，造成假完成。
    if (this.contentFilterRecovery.consumeStaleIdle()) {
      this.pushRaw(event)
      return
    }
    if (this.status !== 'turn-running') {
      this.pushRaw(event)
      return
    }
    if (this.interruptRequested) {
      this.pushInterrupt(event)
      return
    }
    // 兜底：message.updated 已报 ContentFilterError 但没等到 session.error。
    // idle 本身就是这次尝试的收尾，不再登记「待吞 idle」。
    if (this.contentFilter) {
      this.contentFilter = false
      this.handleContentFilter(event, false)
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
    if (this.contentFilter) {
      this.contentFilter = false
      this.handleContentFilter(event, true)
      return
    }
    if (isOpenCodeContentFilterError(event.properties?.error)) {
      // 同一次尝试的第二条信号（idle 兜底先到）：忽略，不判死、不重复处理。
      if (this.contentFilterRecovery.isConsumed()) {
        this.pushRaw(event)
        return
      }
      this.handleContentFilter(event, true)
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
   * 每 turn 最多在同一 turn 内发一条中性「继续」提示（不重放原始输入、不重复已做工作）；
   * 已继续过又被拦则结束本轮并给可读中文错误（保留原始错误），会话保持可用。
   */
  private handleContentFilter(event: MimoEvent, markStaleIdle: boolean): void {
    this.contentFilter = false
    this.contentFilterRecovery.markConsumed()
    if (this.contentFilterRecovery.shouldContinue()) {
      this.contentFilterRecovery.markContinued()
      // 只有 error 触发时（idle 尚未到达）才登记待吞 idle；idle 触发的兜底不用。
      if (markStaleIdle) this.contentFilterRecovery.markStaleIdlePending()
      this.messageError = null
      this.receivedPart = false
      this.pushContentFilterNotice(event)
      void this.sendPrompt(CONTENT_FILTER_CONTINUATION_PROMPT).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.pushOutput({
          raw: { error: message },
          normalized: [
            toSDKMessage({
              type: 'result',
              status: 'error',
              text: `继续请求发送失败：${message}`,
            }),
          ],
          rawContentType: 'error',
        })
        this.markDead(new Error(`MiMo content-filter continuation dispatch failed: ${message}`))
      })
      return
    }
    // 已继续又拦：本轮就此结束，只清待吞标志（保留 consumed），让本轮自己的 idle
    // 正常收尾，同时忽略这一次尝试迟到的重复信号。
    this.contentFilterRecovery.clearStaleIdle()
    const rawError =
      this.messageError ??
      describeRuntimeError(event.properties?.error) ??
      JSON.stringify(event.properties ?? {})
    this.pushContentFilterExhausted(event, rawError)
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
