import type { FC } from 'react'
import type { UsageSourceReport } from '@/lib/sdk/modules/usage'
import { formatPercent, formatTokens } from '../usage-format'

interface SourceOverviewProps {
  sources: UsageSourceReport[]
}

const SourceCard: FC<{ source: UsageSourceReport }> = ({ source }) => {
  const label = {
    claude: 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
    goose: 'Goose',
    pi: 'Pi',
    qwen: 'Qwen Code',
    kimi: 'Kimi Code',
  }[source.source]
  if (source.status === 'unavailable') {
    return (
      <div className="rounded-xl border border-border bg-background p-4 shadow-sm">
        <p className="text-sm font-semibold text-foreground">{label}</p>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">
          所选电脑未安装 ccusage 20.0.19，安装后点击刷新
        </p>
      </div>
    )
  }
  if (source.status === 'error') {
    return (
      <div className="rounded-xl border border-destructive/20 bg-background p-4 shadow-sm">
        <p className="text-sm font-semibold text-foreground">{label}</p>
        <p className="mt-2 line-clamp-3 text-xs leading-5 text-destructive">{source.error}</p>
      </div>
    )
  }
  return (
    <div className="rounded-xl border border-border bg-background p-4 shadow-sm">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">
        {formatTokens(source.totals.totalTokens)}
      </p>
      <p className="mt-2 text-xs text-muted-foreground">
        缓存命中 {formatPercent(source.totals.cacheHitRate)}
      </p>
      <p className="mt-1 text-[11px] text-muted-foreground/70">
        输入 {formatTokens(source.totals.inputTokens)} · 输出{' '}
        {formatTokens(source.totals.outputTokens)}
      </p>
    </div>
  )
}

export const SourceOverview: FC<SourceOverviewProps> = ({ sources }) => (
  <div className="grid grid-cols-2 gap-3 px-4">
    {sources.map((source) => (
      <SourceCard key={source.source} source={source} />
    ))}
  </div>
)
