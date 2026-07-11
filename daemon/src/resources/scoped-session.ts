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
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../runtime/interface'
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

  get sessionId(): string {
    return this.inner.sessionId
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

  async close(): Promise<void> {
    try {
      await this.inner.close()
    } catch (e) {
      console.warn(`[ScopedRuntimeSession] inner.close() failed (session=${this.sessionId}):`, e)
    }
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
    } catch {
      /* best-effort — allow retry on next cleanup call */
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
