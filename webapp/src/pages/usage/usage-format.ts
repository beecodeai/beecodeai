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

export function formatDuration(durationMs: number): string {
  return durationMs < 1_000 ? `${durationMs}ms` : `${(durationMs / 1_000).toFixed(1)} 秒`
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const ageSeconds = Math.floor((now - timestamp) / 1_000)
  if (ageSeconds < 1) return '刚刚'
  if (ageSeconds < 60) return `${ageSeconds} 秒前`

  const ageMinutes = Math.floor(ageSeconds / 60)
  if (ageMinutes < 60) return `${ageMinutes} 分钟前`

  const ageHours = Math.floor(ageMinutes / 60)
  if (ageHours < 24) return `${ageHours} 小时前`
  return '一天前'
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
