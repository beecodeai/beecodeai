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
  const rows = new Map<string, Omit<UsageDailyRow, 'date' | 'cache_hit_rate'>>()
  for (const source of sources) {
    if (source.status !== 'ok') continue
    for (const row of source.daily) {
      const current = rows.get(row.date) ?? emptyUsage()
      current.input_tokens += row.input_tokens
      current.output_tokens += row.output_tokens
      current.cache_read_tokens += row.cache_read_tokens
      current.cache_creation_tokens += row.cache_creation_tokens
      current.total_tokens += row.total_tokens
      rows.set(row.date, current)
    }
  }

  return [...rows.entries()]
    .map(([date, usage]) => ({
      date,
      ...usage,
      cache_hit_rate: cacheHitRate(usage),
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
}

function cacheHitRate(
  usage: Pick<TokenUsage, 'input_tokens' | 'cache_read_tokens'>,
): number | null {
  const total = usage.input_tokens + usage.cache_read_tokens
  return total > 0 ? usage.cache_read_tokens / total : null
}

function emptyUsage() {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    total_tokens: 0,
  }
}

function trim(value: number): string {
  return value
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1')
}
