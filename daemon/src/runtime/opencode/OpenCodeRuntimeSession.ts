/**
 * OpenCodeRuntimeSession — TurnOrientedSession 的纯 V2 实现
 *
 * 用 V2 `client.v2.session.prompt({ delivery, resume })` 实现 launchTurn/steer，
 * 持久 V2 `client.v2.session.events({ sessionID })` SSE 泵产出消息。
 *
 * launchTurn: v2 prompt delivery:'queue' resume:true → 立即返回
 * steer:      v2 prompt delivery:'steer' resume:true → 立即返回
 * doInterrupt: v2 session.interrupt()
 * doClose:     关闭 SSE pump + 清理 config dir + 关闭 server
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { OpencodeClient } from '@opencode-ai/sdk/v2/client'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import { convertV2Event, parseV2SSEEvent } from './converter-v2'

/** OpenCodeRuntimeSession 初始化参数 */
export interface OpenCodeSessionInit {
  sessionId: number
  /** OpenCode session ID（ses_xxx） */
  opencodeSessionId: string
  /** V2 客户端 */
  client: OpencodeClient
  /** V2 config 目录路径（close 时清理） */
  v2ConfigDir?: string
  /** Exclusive durable event sequence captured before a resumed subscription starts. */
  eventsAfter?: string
  /** server 实例（close 时清理） */
  serverInstance?: {
    close(): void
    onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void
  } | null
}

export class OpenCodeRuntimeSession extends TurnOrientedSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  /** OpenCode 服务端 session ID（ses_xxx），供调用方持久化等操作 */
  readonly opencodeSessionId: string
  /** V2 客户端（供历史查询等复用） */
  get opencodeClient(): OpencodeClient {
    return this.client
  }
  private readonly client: OpencodeClient
  private readonly v2ConfigDir?: string
  private readonly eventsAfter?: string
  private readonly serverInstance?: OpenCodeSessionInit['serverInstance']

  private sseStream: AsyncGenerator<unknown> | null = null
  private sseAborter: AbortController | null = null
  private readonly ssePump: Promise<void>
  private removeServerExitListener: (() => void) | null = null
  /** server 已意外退出时，SSE transport 可能永不收束，不能阻塞 scratch cleanup。 */
  private serverExitedUnexpectedly = false

  constructor(init: OpenCodeSessionInit) {
    super()
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.opencodeSessionId
    this.opencodeSessionId = init.opencodeSessionId
    this.client = init.client
    this.v2ConfigDir = init.v2ConfigDir
    this.eventsAfter = init.eventsAfter
    this.serverInstance = init.serverInstance

    this.removeServerExitListener =
      this.serverInstance?.onExit?.((code, signal) => {
        this.handleUnexpectedServerExit(code, signal)
      }) ?? null

    // 启动持久 SSE pump（不 await，后台运行）
    this.sseAborter = new AbortController()
    this.ssePump = this.startSSEPump()
  }

  // ─── TurnOrientedSession 原语 ──────────────────────────────────

  protected async launchTurn(text: string): Promise<void> {
    try {
      await this.client.v2.session.prompt(
        {
          sessionID: this.opencodeSessionId,
          prompt: { text },
          delivery: 'queue',
          resume: true,
        },
        { throwOnError: true },
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[opencode-v2] session ${this.sessionId} launchTurn failed:`, message)
      throw err // 基类 prompt() catch → markDead + return failed
    }
  }

  protected async steer(text: string): Promise<boolean> {
    try {
      await this.client.v2.session.prompt(
        {
          sessionID: this.opencodeSessionId,
          prompt: { text },
          delivery: 'steer',
          resume: true,
        },
        { throwOnError: true },
      )
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[opencode-v2] session ${this.sessionId} steer failed:`, message)
      throw err // 基类 prompt() catch → markDead + return failed
    }
  }

  protected async doInterrupt(): Promise<void> {
    await this.client.v2.session.interrupt(
      {
        sessionID: this.opencodeSessionId,
      },
      { throwOnError: true },
    )
    this.pushOutput({
      raw: { type: 'session.interrupted', sessionID: this.opencodeSessionId },
      normalized: [toSDKMessage({ type: 'interrupted' })],
      rawContentType: 'durable_event',
    })
    this.markTurnEnded()
  }

  protected override propagateCloseErrors(): boolean {
    return true
  }

  protected async doClose(): Promise<void> {
    const errors: unknown[] = []
    // Normal close sends SIGTERM below. Unsubscribe first so it cannot be misclassified as a fatal exit.
    this.removeServerExitListener?.()
    this.removeServerExitListener = null
    // The SSE is persistent while idle, so abort it before closing the server
    // breaker and wait for the pump before WorkerSession can write terminal.
    this.sseAborter?.abort()
    this.sseAborter = null

    if (this.serverInstance) {
      try {
        this.serverInstance.close()
      } catch (error) {
        errors.push(error)
      }
    }

    if (!this.serverExitedUnexpectedly) {
      try {
        await this.waitForSSEPump()
      } catch (error) {
        errors.push(error)
      }
    }
    this.sseStream = null

    if (this.v2ConfigDir) {
      const { rmSync } = await import('node:fs')
      try {
        rmSync(this.v2ConfigDir, { recursive: true, force: true })
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'OpenCode V2 close cleanup failed')
  }

  private async waitForSSEPump(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.ssePump,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('OpenCode V2 SSE pump close timed out')), 5_000)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private handleUnexpectedServerExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.status === 'closing' || this.status === 'dead') return
    const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
    const error = new Error(`OpenCode server exited unexpectedly (${detail})`)
    this.serverExitedUnexpectedly = true
    this.pushOutput({
      raw: { error: error.message, code, signal },
      normalized: [toSDKMessage({ type: 'result', status: 'error', text: error.message } as never)],
      rawContentType: 'error',
    })
    this.markDead(error)
  }

  // ─── SSE 泵（后台持久）────────────────────────────────────────

  private async startSSEPump(): Promise<void> {
    const signal = this.sseAborter?.signal
    if (signal?.aborted) return

    try {
      const sseRes = await this.client.v2.session.events(
        {
          sessionID: this.opencodeSessionId,
          ...(this.eventsAfter ? { after: this.eventsAfter } : {}),
        },
        { signal: signal },
      )
      this.sseStream = sseRes.stream as AsyncGenerator<unknown>

      for await (const raw of this.sseStream) {
        const parsed = parseV2SSEEvent(raw)
        if (!parsed) {
          console.warn(
            `[opencode-v2] session ${this.sessionId} SSE parse failed, raw type=${typeof raw}, content:`,
            typeof raw === 'object' ? JSON.stringify(raw).slice(0, 500) : String(raw).slice(0, 500),
          )
          this.pushOutput({
            raw: { error: 'sse_parse_failed', raw },
            normalized: [],
            rawContentType: 'error',
          })
          if (signal?.aborted) break
          continue
        }

        const result = convertV2Event(parsed)

        // 终端去重：只有当前仍是 turn-running 的第一个 terminal 才生效
        // 防止多-stop / finish 缺失兜底等场景导致一 turn 多条 result + 重复 markTurnEnded
        let shouldMarkTurnEnded = result.turnEnded
        let messages = result.messages
        if (result.turnEnded && this.status !== 'turn-running') {
          shouldMarkTurnEnded = false
          messages = result.messages.filter((m) => m.type !== 'result')
        }

        // 产出消息（0..N normalized + raw）
        // 转换 RuntimeMessage → SDKMessage，使 sdk-adapter 能正确识别 subtype/is_error
        const sdkMessages = messages.map((m) => toSDKMessage(m))
        this.pushOutput({ raw: parsed, normalized: sdkMessages, rawContentType: 'durable_event' })

        // 生命周期信号
        if (shouldMarkTurnEnded) {
          this.markTurnEnded()
        }
        if (result.sessionDead) {
          this.markDead(result.errorMessage ?? 'Session ended')
          break
        }

        // 处理完当前事件后检查 abort，确保刚 yield 的事件不丢失
        if (signal?.aborted) break
      }
    } catch (err) {
      if (signal?.aborted) return
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[opencode-v2] session ${this.sessionId} SSE pump fatal:`, message)
      const errMsg = toSDKMessage({
        type: 'result',
        status: 'error',
        text: `SSE connection error: ${message}`,
      } as never)
      this.pushOutput({
        raw: { error: message },
        normalized: [errMsg as SDKMessage],
        rawContentType: 'error',
      })
      this.markDead(`SSE connection error: ${message}`)
    }
  }
}
