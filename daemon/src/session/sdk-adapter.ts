/**
 * LongLivedSession — IRuntimeSession 代理容器
 *
 * 设计核心：一个 sessionId ↔ 一个 runtimeSession ↔ 多 turn。
 *
 * 架构（Route S）：LongLivedSession 代理 IRuntimeSession
 *   - input: consumeEvents AsyncIterable → runtime.createSession() 注入
 *   - output: runtimeSession.messages() → events 回调 → buffer
 *
 * 状态机：idle ⇄ turn-running → idle，close → closing，consumer 抛错 → dead。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../runtime/interface'

export type SessionStatus = 'idle' | 'turn-running' | 'closing' | 'dead'

/**
 * 从 result/error 消息中提取可读错误文本。
 *
 * result 消息的错误文本可能位于：
 *  - errors[0]（CodeBuddy 400 / ExecutionError 会写入，含原始 provider 错误）
 *  - result（toSDKMessage 的 text 字段）
 * 优先取 errors[0]，缺失时回退 result，保证日志/任务评论能保留原始 Provider 错误
 * （如 HTTP 400 "unknown variant image_url, expected text"）。
 */
function extractErrorMessage(msg: { result?: unknown; errors?: unknown }): string | undefined {
  const errors = (msg as { errors?: unknown }).errors
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0]
    if (typeof first === 'string' && first.length > 0) return first
    if (first != null) return String(first)
  }
  const result = msg.result
  if (typeof result === 'string' && result.length > 0) return result
  return undefined
}

export interface SessionEvents {
  /** 单条 SDK 消息到达（不区分 turn 边界，由调用方根据消息类型判别） */
  onMessage: (msg: SDKMessage) => void
  /** turn 结束（收到 SDKResultMessage 后） */
  onTurnEnd: (info: { status: 'completed' | 'turn-error'; errorMessage?: string }) => void
  /** SDK 子进程异常退出 / for-await 抛出，session 不可用 */
  onDead: (err: unknown) => void
}

interface LongLivedSessionInit {
  sessionId: string
  runtimeSession: IRuntimeSession
  events?: Partial<SessionEvents>
}

export class LongLivedSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly runtimeSession: IRuntimeSession
  private readonly events: Partial<SessionEvents>
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private consumerDone: Promise<void> | null = null

  constructor(init: LongLivedSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSession = init.runtimeSession
    this.events = init.events ?? {}
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  /** 获取底层 runtime session（供 getMessages 等历史查询复用 client） */
  getRuntimeSession(): IRuntimeSession {
    return this.runtimeSession
  }

  /** 启动后台 for-await 消费循环。必须在 session 注册到 registry 后调用一次。 */
  start(): void {
    if (this.consumerDone) return
    this.consumerDone = this.runConsumer()
  }

  /** IRuntimeSession.messages() — 消息输出流（拉模型） */
  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      for await (const msg of this.runtimeSession.messages()) {
        this.events.onMessage?.(msg)

        const m = msg as unknown as {
          type: string
          subtype?: string
          is_error?: boolean
        }
        if (m.type === 'result') {
          const isError = m.is_error === true || m.subtype !== 'success'
          const status = isError ? 'turn-error' : 'completed'
          if (this._status === 'turn-running') {
            this._status = 'idle'
          }
          this._lastTurnAt = undefined
          this.events.onTurnEnd?.({
            status,
            errorMessage: isError
              ? extractErrorMessage(m as { result?: unknown; errors?: unknown })
              : undefined,
          })
        }
        yield msg
      }
    } catch (err) {
      this._status = 'dead'
      const errMsg = err instanceof Error ? err.message : String(err)
      console.error(`[sdk-adapter] session ${this.sessionId} consumer died: ${errMsg}`)
      if (err instanceof Error && err.stack) {
        console.error(err.stack)
      } else {
        console.error('[sdk-adapter] non-Error throw:', err)
      }
      this.events.onDead?.(err)
    }
  }

  /** 内部：后台消费 messages() */
  private async runConsumer(): Promise<void> {
    for await (const _ of this.messages()) {
      /* drain — events triggered inside messages() */
    }
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }

  // ─── IRuntimeSession 代理方法 ──────────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    return this.runtimeSession.prompt(input)
  }

  async interrupt(): Promise<void> {
    await this.runtimeSession.interrupt()
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    if (this.consumerDone) {
      try {
        await Promise.race([this.consumerDone, new Promise<void>((r) => setTimeout(r, 500))])
      } catch {
        /* ignore */
      }
    }
    try {
      await this.runtimeSession.close()
    } catch {
      /* best-effort */
    }
  }

  /** 上下文窗口用量：Runtime 支持则透传，不支持则返回 unavailable */
  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    return (
      this.runtimeSession.getContextUsage?.() ?? {
        status: 'unavailable',
        reason: 'sdk_not_supported',
        message: '当前 Runtime 暂不支持上下文窗口用量查询。',
      }
    )
  }
}
