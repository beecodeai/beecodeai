/**
 * ScopedRuntimeSession — 包装 IRuntimeSession，确保资源 scope 生命周期
 *
 * 双层兜底:
 * - messages() 的 finally 块（正常结束/SDK 抛错/stream close）
 * - 显式 close() 调用
 *
 * 两边都会触发 scope.kill() + scope.close()，但通过 cleanupGuard
 * 确保只执行一次。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { getSessionCloseGraceMs } from '../env-config'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../runtime/interface'
import type { RuntimeResourceScope } from './interface'

/** scope 清理完成后的回调（用于注销多 session 注册表） */
export type ScopeCleanupCallback = (sessionId: string) => void

export class ScopedRuntimeSession implements IRuntimeSession {
  private readonly inner: IRuntimeSession
  private readonly scope: RuntimeResourceScope
  private readonly onScopeCleanup?: ScopeCleanupCallback
  private cleanedUp = false

  constructor(
    inner: IRuntimeSession,
    scope: RuntimeResourceScope,
    onScopeCleanup?: ScopeCleanupCallback,
  ) {
    this.inner = inner
    this.scope = scope
    this.onScopeCleanup = onScopeCleanup
  }

  /** 获取被包装的底层 runtime session（供 history query 等场景类型窄化） */
  getInner(): IRuntimeSession {
    return this.inner
  }

  get sessionId(): string {
    return this.inner.sessionId
  }

  get runtimeSessionId(): string {
    return this.inner.runtimeSessionId
  }

  async *messages(): AsyncIterable<SDKMessage> {
    try {
      yield* this.inner.messages()
    } finally {
      await this.cleanup()
    }
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    return this.inner.prompt(input)
  }

  async interrupt(): Promise<void> {
    await this.inner.interrupt()
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    return (
      (await this.inner.getContextUsage?.()) ?? {
        status: 'unavailable',
        reason: 'sdk_not_supported',
        message: '当前 Runtime 暂不支持上下文窗口用量查询。',
      }
    )
  }

  async close(): Promise<void> {
    // 先发关闭信号——各 runtime close 实现差异大，
    // 有些同步返回（Claude inbox.close()），有些异步等待。
    // 用 Promise.race：inner.close() 在 grace 内完成则立即继续，
    // 超时则兜底 cleanup（避免 SIGKILL 误报）。
    const closePromise = this.inner.close().catch(() => {
      /* intentionally swallow — best-effort close signal */
    })
    const graceTimeout = new Promise<void>((resolve) =>
      setTimeout(resolve, getSessionCloseGraceMs()),
    )
    await Promise.race([closePromise, graceTimeout])

    await this.cleanup()
  }

  private async cleanup(): Promise<void> {
    if (this.cleanedUp) return
    try {
      await this.scope.kill()
    } catch {
      /* best-effort */
    }
    try {
      await this.scope.close()
    } catch (err) {
      console.error(`[scoped-session] scope.close failed for session=${this.sessionId}: ${err}`)
      return
    }
    this.cleanedUp = true
    // 通知外部注销 scope（多 session 注册表）
    try {
      this.onScopeCleanup?.(this.scope.sessionId)
    } catch {
      /* best-effort */
    }
  }
}
