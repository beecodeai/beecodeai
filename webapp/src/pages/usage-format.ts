import type { TokenUsage, UsageDailyRow, UsageSourceReport } from '@/lib/sdk/modules/usage'

export function formatTokens(value: number): string {
  if (value >= 1_000_000_000) return `${trim(value / 1_000_000_000)}B`
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`
  if (value >= 1_000) return `${trim(value / 1_000)}K`
  return String(value)
}

export function formatPercent(value: number | null): string {
  return value == null ? '—' : `${(value * 100).toFixed(1)}%`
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

function emptyUsage() {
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
