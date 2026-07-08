/**
 * NoopResourceScope — 资源管控不可用时的降级实现
 *
 * 所有方法均为 no-op，stats() 返回全零。
 * 保留 fallbackReason 供 daemon/info 报告。
 */

import type { FallbackReason, ResourceStats, RuntimeResourceScope } from './interface'

/** 已降级告警的 reason 集合（同一原因只告警一次） */
const warnedReasons = new Set<string>()

/**
 * 创建 Noop scope 并发出一次性降级告警。
 *
 * @param sessionId — session ID
 * @param reason — 降级原因
 */
export function createNoopScope(sessionId: string, reason: FallbackReason): NoopResourceScope {
  if (!warnedReasons.has(reason)) {
    warnedReasons.add(reason)
    console.warn(`[ResourceGuard] 资源管控降级: ${reason}（scope=noop）`)
  }
  return new NoopResourceScope(sessionId, reason)
}

export class NoopResourceScope implements RuntimeResourceScope {
  readonly sessionId: string
  readonly fallbackReason: FallbackReason

  constructor(sessionId: string, reason: FallbackReason) {
    this.sessionId = sessionId
    this.fallbackReason = reason
  }

  async attachPid(_pid: number): Promise<void> {
    // no-op
  }

  async kill(): Promise<void> {
    // no-op
  }

  async stats(): Promise<ResourceStats> {
    return {
      cpuUsageUsec: 0,
      cpuThrottledUsec: 0,
      cpuNrThrottled: 0,
      memoryCurrent: 0,
      memoryPeak: 0,
      pidsCurrent: 0,
      ioStats: [],
    }
  }

  async close(): Promise<void> {
    // no-op
  }
}

export type { FallbackReason }
