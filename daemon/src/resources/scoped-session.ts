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

  /** 获取被包装的底层 runtime session（供 history query 等场景类型窄化） */
  getInner(): IRuntimeSession {
    return this.inner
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
    const graceMs = getSessionCloseGraceMs()
    let timer: ReturnType<typeof setTimeout> | undefined

    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs)
      if (timer && typeof timer.unref === 'function') {
        timer.unref()
      }
    })

    // Catch rejected inner.close() to prevent unhandledRejection
    // when Promise.race discards the losing promise
    const innerClose = this.inner.close().catch(() => {
      /* intentionally swallow — promise discarded by race */
    })

    await Promise.race([innerClose, timeoutPromise])

    if (timer) clearTimeout(timer)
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
