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

import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeOutput,
} from '../runtime/interface'

export type SessionStatus = 'idle' | 'turn-running' | 'closing' | 'dead'

/**
 * 从 result/error 消息中提取可读错误文本。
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
  /** RuntimeOutput 到达（含 raw + 0..N normalized） */
  onOutput: (output: RuntimeOutput) => void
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
  get runtimeSessionId(): string {
    return this.runtimeSession.runtimeSessionId
  }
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

  /** IRuntimeSession.messages() — RuntimeOutput 输出流（拉模型） */
  async *messages(): AsyncGenerator<RuntimeOutput> {
    try {
      for await (const output of this.runtimeSession.messages()) {
        this.events.onOutput?.(output)

        // 检测 turn 结束：检查 normalized 中的 result 类型
        for (const msg of output.normalized) {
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
        }
        yield output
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
    try {
      return (
        (await this.runtimeSession.getContextUsage?.()) ?? {
          status: 'unavailable',
          reason: 'sdk_not_supported',
          message: '当前 Runtime 暂不支持上下文窗口用量查询。',
        }
      )
    } catch {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: '获取上下文窗口用量失败。',
      }
    }
  }
}
