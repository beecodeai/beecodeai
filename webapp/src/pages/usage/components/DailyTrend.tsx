import type { FC } from 'react'
import type { UsageDailyRow } from '@/lib/sdk/modules/usage'
import { formatPercent, formatTokens } from '../usage-format'

interface DailyTrendProps {
  daily: UsageDailyRow[]
}

const EmptyRow: FC<{ text: string }> = ({ text }) => (
  <p className="bg-background px-4 py-8 text-center text-sm text-muted-foreground">{text}</p>
)

const DailyRow: FC<{ row: UsageDailyRow }> = ({ row }) => (
  <div className="flex items-center gap-3 px-4 py-3">
    <div className="w-16 text-sm font-medium text-foreground">{row.date.slice(5)}</div>
    <div className="min-w-0 flex-1">
      <div className="text-sm text-foreground">{formatTokens(row.totalTokens)}</div>
      <div className="mt-0.5 text-xs text-muted-foreground">
        输入 {formatTokens(row.inputTokens)} · 输出 {formatTokens(row.outputTokens)}
        {row.callCount !== undefined ? ` · DSH 调用 ${row.callCount.toLocaleString()} 次` : ''}
      </div>
    </div>
    <div className="text-right">
      <div className="text-sm tabular-nums text-foreground">{formatPercent(row.cacheHitRate)}</div>
      <div className="text-[11px] text-muted-foreground">缓存命中</div>
    </div>
  </div>
)

export const DailyTrend: FC<DailyTrendProps> = ({ daily }) => {
  if (daily.length === 0) return <EmptyRow text="没有可用的每日数据" />

  return (
    <div className="divide-y divide-border bg-background">
      {daily.map((row) => (
        <DailyRow key={row.date} row={row} />
      ))}
    </div>
  )
}
