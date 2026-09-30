import type { FC } from 'react'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { UsageSourceReport } from '@/lib/sdk/modules/usage'
import { formatPercent, formatTokens } from '../usage-format'

interface SourceOverviewProps {
  sources: UsageSourceReport[]
}

/**
 * 每个 Runtime 独立一张小卡片，展示自己的总用量。
 * 卡片之间不做跨 Runtime 合计；标题由页面决定，这里不自带分区标题。
 */
const RuntimeCard: FC<{ source: UsageSourceReport }> = ({ source }) => {
  const label = getRuntimeLabel(source.source)

  if (source.status === 'unavailable') {
    return (
      <div className="rounded-2xl bg-background p-3.5 shadow-sm">
        <p className="truncate text-xs text-muted-foreground">{label}</p>
        <p className="mt-1.5 text-xs leading-5 text-muted-foreground">来源不可用</p>
      </div>
    )
  }

  if (source.status === 'error') {
    return (
      <div className="rounded-2xl bg-background p-3.5 shadow-sm">
        <p className="truncate text-xs text-muted-foreground">{label}</p>
        <p className="mt-1.5 line-clamp-3 text-[11px] leading-5 text-destructive">{source.error}</p>
      </div>
    )
  }

  return (
    <div className="rounded-2xl bg-background p-3.5 shadow-sm">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-2xl font-bold tracking-tight tabular-nums text-foreground">
        {formatTokens(source.totals.totalTokens)}
      </p>
      <p className="mt-1.5 text-[11.5px] leading-[1.6] text-muted-foreground">
        缓存命中{' '}
        <span className="text-foreground">{formatPercent(source.totals.cacheHitRate)}</span>
      </p>
      <p className="mt-0.5 text-[11px] leading-[1.6] text-muted-foreground/80">
        输入 {formatTokens(source.totals.inputTokens)} · 输出{' '}
        {formatTokens(source.totals.outputTokens)}
      </p>
      {(source.callCount !== undefined || source.totals.reasoningTokens !== undefined) && (
        <p className="mt-0.5 text-[11px] leading-[1.6] text-muted-foreground/80">
          {source.callCount !== undefined && `调用 ${source.callCount.toLocaleString()} 次`}
          {source.callCount !== undefined && source.totals.reasoningTokens !== undefined && ' · '}
          {source.totals.reasoningTokens !== undefined &&
            `思考 ${formatTokens(source.totals.reasoningTokens)}`}
        </p>
      )}
    </div>
  )
}

export const SourceOverview: FC<SourceOverviewProps> = ({ sources }) => (
  <div className="grid grid-cols-2 gap-2.5">
    {sources.map((source) => (
      <RuntimeCard key={source.source} source={source} />
    ))}
  </div>
)
