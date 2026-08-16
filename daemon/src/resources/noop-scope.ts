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
export function createNoopScope(sessionId: number, reason: FallbackReason): NoopResourceScope {
  if (!warnedReasons.has(reason)) {
    warnedReasons.add(reason)
    console.warn(`[ResourceGuard] 资源管控降级: ${reason}（scope=noop）`)
  }
  return new NoopResourceScope(sessionId, reason)
}

export class NoopResourceScope implements RuntimeResourceScope {
  readonly sessionId: number
  readonly fallbackReason: FallbackReason

  constructor(sessionId: number, reason: FallbackReason) {
    this.sessionId = sessionId
    this.fallbackReason = reason
  }

  async attachPid(_pid: number): Promise<void> {
    // no-op
  }

  async isAlive(): Promise<boolean> {
    // Noop scope 无实际资源，永远 alive
    return true
  }

  async kill(): Promise<void> {
    // no-op
  }

  async waitUntilEmpty(_timeoutMs: number): Promise<boolean> {
    return true
  }

  async readCpuMax(): Promise<{ quota: number; period: number; isMax: boolean }> {
    // Noop scope 无 cgroup，返回 isMax 禁用 CPU 熔断
    return { quota: 0, period: 100_000, isMax: true }
  }

  async stats(): Promise<ResourceStats> {
    return {
      cpuUsageUsec: 0,
      cpuUserUsec: 0,
      cpuSystemUsec: 0,
      cpuNrPeriods: 0,
      cpuThrottledUsec: 0,
      cpuNrThrottled: 0,
      memoryCurrent: 0,
      memoryPeak: 0,
      memoryAnon: 0,
      memoryFile: 0,
      memoryEvents: { high: 0, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
      pidsCurrent: 0,
      ioStats: [],
      cpuPressure: {
        some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
        full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
      },
      memoryPressure: {
        some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
        full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
      },
      ioPressure: {
        some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
        full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
      },
    }
  }

  async close(_signal?: AbortSignal): Promise<void> {
    // no-op
  }
}

export type { FallbackReason }
