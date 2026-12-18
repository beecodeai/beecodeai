/**
 * OpenCode v2 Runtime Session — TurnOrientedSession 的 v2 实现。
 *
 * 输入/输出语义与 v1 相同：prompt 起 turn 或 steer，SSE 事件驱动 normalized 输出。
 * v2 差异：会话与事件走官方 @opencode/client；事件是细粒度的 session.text/reasoning/
 * tool/step/execution 系列；完成终态是 session.execution.succeeded/failed/interrupted。
 */

import type { OpenCodeClient, EventSubscribeOutput as OpenCodeV2Event } from '@opencode/client'
import type { RuntimeContextUsageResult } from '../interface'
import { readOpenCodeV2SessionId } from '../shared/opencode-v2-converter'
import { OpenCodeV2UsageTracker } from '../shared/opencode-v2-usage'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'

interface OpenCodeModel {
  providerID: string
  modelID: string
}

export interface OpenCodeSessionInit {
  sessionId: number
  opencodeSessionId: string
  client: OpenCodeClient
  /** Builtin mode omits it so opencode uses its own configured default model. */
  model?: OpenCodeModel
  /** 模型名 [1m]/[128k] 后缀解析出的窗口；未知时不传。 */
  contextWindow?: number
  serverInstance?: {
    close(): void
    onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void
  } | null
}

function asEvent(raw: unknown): OpenCodeV2Event | null {
  if (!raw || typeof raw !== 'object' || typeof (raw as { type?: unknown }).type !== 'string') {
    return null
  }
  return raw as OpenCodeV2Event
}

export abstract class OpenCodeSessionBase extends TurnOrientedSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  readonly opencodeSessionId: string

  get opencodeClient(): OpenCodeClient {
    return this.client
  }

  protected readonly client: OpenCodeClient
  protected readonly defaultModel?: OpenCodeModel
  protected readonly usage: OpenCodeV2UsageTracker
  private readonly serverInstance?: OpenCodeSessionInit['serverInstance']
  private readonly sseAborter = new AbortController()
  private readonly ssePump: Promise<void>
  protected readonly toolNames = new Map<string, string>()
  private removeServerExitListener: (() => void) | null = null
  private serverExitedUnexpectedly = false
  protected interruptRequested = false
  protected messageError: string | null = null
  protected currentModel?: OpenCodeModel
  private readySettled = false
  private resolveReady!: () => void
  private rejectReady!: (error: Error) => void
  private readonly readyPromise: Promise<void>

  constructor(init: OpenCodeSessionInit) {
    super()
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.opencodeSessionId
    this.opencodeSessionId = init.opencodeSessionId
    this.client = init.client
    this.defaultModel = init.model
    this.usage = new OpenCodeV2UsageTracker({
      ...(init.contextWindow !== undefined ? { contextWindow: init.contextWindow } : {}),
    })
    this.serverInstance = init.serverInstance
    this.removeServerExitListener =
      this.serverInstance?.onExit?.((code, signal) =>
        this.handleUnexpectedServerExit(code, signal),
      ) ?? null
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.ssePump = this.consumeEvents().catch((error) => this.handleSseFailure(error))
  }

  async ready(): Promise<void> {
    await this.readyPromise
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
      await this.client.session.interrupt({ sessionID: this.opencodeSessionId })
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
    if (errors.length > 1) throw new AggregateError(errors, 'OpenCode v2 close cleanup failed')
  }

  protected async sendPrompt(text: string): Promise<void> {
    await this.client.session.prompt({
      sessionID: this.opencodeSessionId,
      text,
      delivery: 'steer',
    })
  }

  private resetTurnState(): void {
    this.messageError = null
    this.interruptRequested = false
    this.toolNames.clear()
  }

  /** step 事件可能没带 model；用构造期的默认模型兜底。 */
  protected usageModel(): { providerID: string; id: string } | undefined {
    const model = this.currentModel ?? this.defaultModel
    return model ? { providerID: model.providerID, id: model.modelID } : undefined
  }

  protected abstract consumeSessionEvent(event: OpenCodeV2Event): void

  private async consumeEvents(): Promise<void> {
    const stream = this.client.event.subscribe({ signal: this.sseAborter.signal })
    for await (const raw of stream) {
      if (this.sseAborter.signal.aborted) return
      const event = asEvent(raw)
      if (!event) continue
      this.markReady()
      if (event.type === 'server.connected') continue
      const sessionID = readOpenCodeV2SessionId(event)
      if (sessionID !== undefined) {
        if (sessionID !== this.opencodeSessionId) continue
      } else if (!/^(session\.|permission\.|form\.)/.test(event.type)) {
        // 全局事件（provider/model/config 等）不落任何会话的原始记录。
        continue
      }
      this.consumeSessionEvent(event)
      if (this.status === 'dead') return
    }
    if (!this.sseAborter.signal.aborted && this.status !== 'dead') {
      throw new Error('OpenCode v2 event stream closed unexpectedly')
    }
  }

  private markReady(): void {
    if (this.readySettled) return
    this.readySettled = true
    this.resolveReady()
  }

  private failReady(error: Error): void {
    if (this.readySettled) return
    this.readySettled = true
    this.rejectReady(error)
  }

  protected pushInterrupt(event: OpenCodeV2Event): void {
    this.interruptRequested = false
    this.pushOutput({
      raw: event,
      normalized: [toSDKMessage({ type: 'interrupted' })],
      rawContentType: 'durable_event',
    })
    this.markTurnEnded()
  }

  protected pushRaw(event: OpenCodeV2Event): void {
    this.pushOutput({ raw: event, normalized: [], rawContentType: 'durable_event' })
  }

  private handleUnexpectedServerExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.status === 'closing' || this.status === 'dead') return
    const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
    const error = new Error(`OpenCode v2 server exited unexpectedly (${detail})`)
    this.serverExitedUnexpectedly = true
    this.pushOutput({
      raw: { error: error.message, code, signal },
      normalized: [toSDKMessage({ type: 'result', status: 'error', text: error.message })],
      rawContentType: 'error',
    })
    this.markDead(error)
  }

  private handleSseFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.failReady(error instanceof Error ? error : new Error(message))
    if (this.sseAborter.signal.aborted || this.status === 'dead') return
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

async function waitForPump(pump: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pump,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('OpenCode v2 SSE pump close timed out')), 5_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
