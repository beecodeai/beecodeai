import type { FC } from 'react'
import type { UsageDailyRow } from '@/lib/sdk/modules/usage'
import { cn } from '@/lib/utils'
import { formatPercent, formatTokens } from '../usage-format'

interface DailyTrendProps {
  daily: UsageDailyRow[]
  /** 报告覆盖的最后一天（即今天），用于标注「今日统计中」。 */
  until: string
}

const DailyRow: FC<{
  row: UsageDailyRow
  max: number
  isToday: boolean
  showDivider: boolean
}> = ({ row, max, isToday, showDivider }) => {
  const percent = max > 0 ? (row.totalTokens / max) * 100 : 0
  return (
    <div className={cn('py-2.5', showDivider && 'border-t border-border')}>
      <div className="flex items-center gap-2.5">
        <span className="w-10 shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {row.date.slice(5)}
        </span>
        <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
          <div
            className={cn('h-full rounded-full', isToday ? 'bg-primary/25' : 'bg-primary')}
            style={{ width: `${percent}%`, minWidth: row.totalTokens > 0 ? 3 : 0 }}
          />
        </div>
        <span className="w-[70px] shrink-0 text-right text-[12.5px] font-semibold tabular-nums text-foreground">
          {formatTokens(row.totalTokens)}
        </span>
      </div>
      <p className="mt-1 pl-[50px] text-[10.5px] leading-4 text-muted-foreground">
        缓存命中 {formatPercent(row.cacheHitRate)}
        {isToday ? ' · 今日统计中' : ''}
      </p>
    </div>
  )
}

/**
 * 每日趋势：时间轴纵向、数值横向 —— 每天一行横向条。
 * 不使用颜色图例：每行自带日期、条长、数值与缓存命中，当天行内标注。
 */
export const DailyTrend: FC<DailyTrendProps> = ({ daily, until }) => {
  if (daily.length === 0) {
    return (
      <p className="rounded-2xl bg-background px-4 py-8 text-center text-sm text-muted-foreground shadow-sm">
        没有可用的每日数据
      </p>
    )
  }

  const rows = [...daily].sort((a, b) => a.date.localeCompare(b.date))
  const max = rows.reduce((value, row) => Math.max(value, row.totalTokens), 0)
  const total = rows.reduce((sum, row) => sum + row.totalTokens, 0)
  const peak = rows.reduce(
    (best, row) => (row.totalTokens > best.totalTokens ? row : best),
    rows[0],
  )

  return (
    <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
      <p className="px-4 pt-3 text-xs text-muted-foreground">
        日均 {formatTokens(total / rows.length)} · 峰值 {formatTokens(peak.totalTokens)}（
        {peak.date.slice(5)}）
      </p>
      <div className="px-4 pb-1">
        {rows.map((row, index) => (
          <DailyRow
            key={row.date}
            row={row}
            max={max}
            isToday={row.date === until}
            showDivider={index > 0}
          />
        ))}
      </div>
    </div>
  )
}
