/**
 * LongLivedSession — local RuntimeSessionHandle
 *
 * 组合本进程 IRuntimeSession，供 Daemon 以最小控制面编排。
 *
 * 架构（Route S）：
 *   - input: prompt driver → RuntimeSessionHandle.prompt()
 *   - output: runtimeSession.messages() → events 回调 → buffer
 *
 * Registry 维护 session 生命周期状态；本类只负责 local 输出消费与控制转发。
 */

import type { ScopeCleanupOutcome } from '../resources/interface'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeOutput,
  RuntimeSessionHandle,
} from '../runtime/interface'

/** Runtime adapters that keep their own turn state share this vocabulary. */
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

export class LongLivedSession implements RuntimeSessionHandle {
  private readonly sessionId: string
  get runtimeSessionId(): string {
    return this.runtimeSession.runtimeSessionId
  }
  private readonly runtimeSession: IRuntimeSession
  private readonly events: Partial<SessionEvents>
  private isDead = false
  private consumerDone: Promise<void> | null = null

  constructor(init: LongLivedSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSession = init.runtimeSession
    this.events = init.events ?? {}
  }

  /** 启动后台 for-await 消费循环。必须在 Registry entry 准备后调用一次。 */
  start(): void {
    if (this.consumerDone) return
    this.consumerDone = this.runConsumer()
  }

  /** local 输出路径：在 wrapper 内部消费 IRuntimeSession.messages()。 */
  private async runConsumer(): Promise<void> {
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
            this.events.onTurnEnd?.({
              status,
              errorMessage: isError
                ? extractErrorMessage(m as { result?: unknown; errors?: unknown })
                : undefined,
            })
          }
        }
      }
    } catch (err) {
      this.isDead = true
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

  // ─── RuntimeSessionHandle 代理方法 ─────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    return this.runtimeSession.prompt(input)
  }

  async interrupt(): Promise<void> {
    await this.runtimeSession.interrupt()
  }

  async close(): Promise<void> {
    if (this.isDead) return
    try {
      await this.runtimeSession.close()
    } catch {
      /* best-effort */
    }
    if (this.consumerDone) {
      try {
        await Promise.race([this.consumerDone, new Promise<void>((r) => setTimeout(r, 500))])
      } catch {
        /* ignore */
      }
    }
  }

  getCleanupOutcome(): ScopeCleanupOutcome | undefined {
    return this.runtimeSession.getCleanupOutcome?.()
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
