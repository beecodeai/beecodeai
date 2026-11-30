import type { TokenUsage } from './usage-report-types'

/**
 * 本地取数器共用的 token 计数器。
 *
 * 口径与 ccusage 对齐：`inputTokens` 不含缓存读；`totalTokens` 是 provider 回报的
 * 总量（= inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens）。
 * 缓存命中率按 inputTokens + cacheReadTokens 计算，和 `usage-report` 的展示口径一致。
 */
export interface UsageTokenCounter {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  calls: number
}

export function emptyUsageTokenCounter(): UsageTokenCounter {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    calls: 0,
  }
}

export function addUsageTokenCounter(target: UsageTokenCounter, value: UsageTokenCounter): void {
  target.inputTokens += value.inputTokens
  target.outputTokens += value.outputTokens
  target.cacheReadTokens += value.cacheReadTokens
  target.cacheCreationTokens += value.cacheCreationTokens
  target.totalTokens += value.totalTokens
  target.calls += value.calls
}

export function usageTokenUsage(counter: UsageTokenCounter): TokenUsage {
  const totalInput = counter.inputTokens + counter.cacheReadTokens
  return {
    inputTokens: counter.inputTokens,
    outputTokens: counter.outputTokens,
    cacheReadTokens: counter.cacheReadTokens,
    cacheCreationTokens: counter.cacheCreationTokens,
    totalTokens: counter.totalTokens,
    cacheHitRate: totalInput > 0 ? counter.cacheReadTokens / totalInput : null,
  }
}
