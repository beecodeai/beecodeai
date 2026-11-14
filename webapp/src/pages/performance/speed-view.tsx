import { ChevronRight } from 'lucide-react'
import { type FC, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import type { PerformanceGroup, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useProviderStore } from '@/services/provider-store'
import { DataCompletenessNotice } from './data-completeness'
import { formatMsCompactRange, formatPercent, formatSpeed } from './format'

/** 概览默认只展示输出速度最高的这几个；超出部分可展开。 */
const DEFAULT_VISIBLE = 5

const Metric: FC<{ label: string; value: string; className?: string }> = ({
  label,
  value,
  className,
}) => (
  <div className={`min-w-0 ${className ?? ''}`}>
    <p className="whitespace-nowrap text-[10.5px] leading-[1.35] text-muted-foreground">{label}</p>
    <p className="mt-1 text-[15px] font-semibold tabular-nums text-foreground">{value}</p>
  </div>
)

const ModelCard: FC<{ group: PerformanceGroup; providerName: string; onOpen: () => void }> = ({
  group,
  providerName,
  onOpen,
}) => {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="relative w-full rounded-2xl bg-background p-5 pr-7 text-left shadow-sm active:bg-muted"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-foreground">
          {group.requestedModel ?? '未知模型'}
        </span>
        <span className="max-w-[45%] shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {providerName}
        </span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-2 gap-y-4 text-left min-[360px]:grid-cols-3 min-[420px]:gap-x-4">
        <Metric label="首可见输出" value={formatMsCompactRange(group.metrics.firstOutput)} />
        <Metric label="输出速度" value={formatSpeed(group.metrics.visibleTokensPerSecond)} />
        <Metric
          className="col-span-2 min-[360px]:col-span-1"
          label="请求总时长"
          value={formatMsCompactRange(group.metrics.requestTotal)}
        />
      </div>
      <p className="mt-3 whitespace-nowrap text-[10px] leading-[1.4] text-muted-foreground min-[360px]:text-[11px]">
        请求 {group.requests} · 成功率 {formatPercent(group.successRate)} · 首字延迟{' '}
        {formatMsCompactRange(group.firstModelEvent)}
      </p>
      <ChevronRight
        size={16}
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground"
      />
    </button>
  )
}

export const SpeedView: FC<{ summary: PerformanceSummary }> = ({ summary }) => {
  const navigate = useNavigate()
  const providers = useProviderStore((state) => state.providers)
  const [expanded, setExpanded] = useState(false)
  const models = useMemo(
    () =>
      [...summary.byModel].sort(
        (a, b) =>
          (b.metrics.visibleTokensPerSecond ?? -1) - (a.metrics.visibleTokensPerSecond ?? -1) ||
          b.requests - a.requests,
      ),
    [summary.byModel],
  )
  const providerName = (id: number | null) =>
    id === null ? '—' : (providers.find((provider) => provider.id === id)?.name ?? `#${id}`)

  const visible = expanded ? models : models.slice(0, DEFAULT_VISIBLE)
  return (
    <div className="animate-page-enter space-y-5">
      {models.length === 0 ? (
        <p className="rounded-2xl bg-background px-4 py-10 text-center text-sm text-muted-foreground shadow-sm">
          窗口内没有模型请求
        </p>
      ) : (
        <section>
          <SectionLabel
            title="概览"
            subtitle={`P50–P95 · 按输出速度排序 · 前 ${Math.min(DEFAULT_VISIBLE, models.length)}（共 ${models.length}）`}
          />
          <div className="space-y-3">
            {visible.map((group) => (
              <ModelCard
                key={group.key}
                group={group}
                providerName={providerName(group.providerId)}
                onOpen={() => navigate(`/performance/models/${encodeURIComponent(group.key)}`)}
              />
            ))}
            {!expanded && models.length > DEFAULT_VISIBLE && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="w-full rounded-2xl bg-background py-3 text-center text-sm font-medium text-primary shadow-sm active:bg-muted"
              >
                查看全部 {models.length} 个模型
              </button>
            )}
          </div>
        </section>
      )}
      <DataCompletenessNotice totals={summary.totals} />
    </div>
  )
}
