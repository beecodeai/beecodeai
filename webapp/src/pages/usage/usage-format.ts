import type {
  TokenUsage,
  UsageDailyRow,
  UsageModelRow,
  UsageSource,
  UsageSourceReport,
} from '@/lib/sdk/modules/usage'

export type UsageModelWithSource = UsageModelRow & { source: UsageSource }

export function formatTokens(value: number): string {
  if (value >= 1_000_000_000) return `${trim(value / 1_000_000_000)}B`
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`
  if (value >= 1_000) return `${trim(value / 1_000)}K`
  return String(value)
}

export function formatPercent(value: number | null): string {
  return value == null ? '—' : `${(value * 100).toFixed(1)}%`
}

export function formatDuration(durationMs: number): string {
  return durationMs < 1_000 ? `${durationMs}ms` : `${(durationMs / 1_000).toFixed(1)} 秒`
}

/** Runtime 卡片按各自总 Token 降序；不可用/错误的来源垫底并保持原有相对顺序。 */
export function sortUsageSources(sources: UsageSourceReport[]): UsageSourceReport[] {
  return [...sources].sort((a, b) => {
    const aOk = a.status === 'ok'
    const bOk = b.status === 'ok'
    if (aOk !== bOk) return aOk ? -1 : 1
    if (!aOk || !bOk) return 0
    return b.totals.totalTokens - a.totals.totalTokens
  })
}

/**
 * 跨来源合并模型用量并做全局降序。
 *
 * 同名模型不跨 Runtime 合并：同一模型名在不同来源各保留一行，用 source 区分。
 * 排序按 totalTokens 降序，同值依次按 model、source 升序，保证结果稳定可复现。
 */
export function combineUsageModels(sources: UsageSourceReport[]): UsageModelWithSource[] {
  const models: UsageModelWithSource[] = []
  for (const source of sources) {
    if (source.status !== 'ok') continue
    for (const model of source.models) models.push({ ...model, source: source.source })
  }

  return models.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    if (a.model !== b.model) return a.model < b.model ? -1 : 1
    if (a.source === b.source) return 0
    return a.source < b.source ? -1 : 1
  })
}

export function combineDailyUsage(sources: UsageSourceReport[]): UsageDailyRow[] {
  const rows = new Map<string, Omit<UsageDailyRow, 'date' | 'cacheHitRate'>>()
  for (const source of sources) {
    if (source.status !== 'ok') continue
    for (const row of source.daily) {
      const current = rows.get(row.date) ?? emptyUsage()
      current.inputTokens += row.inputTokens
      current.outputTokens += row.outputTokens
      current.cacheReadTokens += row.cacheReadTokens
      current.cacheCreationTokens += row.cacheCreationTokens
      current.totalTokens += row.totalTokens
      // callCount 只有 DeepSeek Harness 会上报：token 是全来源合计，调用数只能是 DSH 的
      // 局部值，因此只累加 DSH 一个来源，界面按「DSH 调用 N 次」标注，不冒充全天总调用数。
      if (source.source === 'deepseekharness' && row.callCount !== undefined) {
        current.callCount = (current.callCount ?? 0) + row.callCount
      }
      rows.set(row.date, current)
    }
  }

  return [...rows.entries()]
    .map(([date, usage]) => ({
      date,
      ...usage,
      cacheHitRate: cacheHitRate(usage),
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
}

function cacheHitRate(usage: Pick<TokenUsage, 'inputTokens' | 'cacheReadTokens'>): number | null {
  const total = usage.inputTokens + usage.cacheReadTokens
  return total > 0 ? usage.cacheReadTokens / total : null
}

function emptyUsage(): Omit<UsageDailyRow, 'date' | 'cacheHitRate'> {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
  }
}

function trim(value: number): string {
  return value
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1')
}
