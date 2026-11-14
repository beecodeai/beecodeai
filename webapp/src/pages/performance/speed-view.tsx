import { ChevronRight } from 'lucide-react'
import { type FC, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import type { PerformanceGroup, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useProviderStore } from '@/services/provider-store'
import { DataCompletenessNotice } from './data-completeness'
import { formatMsRange, formatPercent, formatSpeed } from './format'

/** 概览默认只展示输出速度最高的这几个；超出部分可展开。 */
const DEFAULT_VISIBLE = 5

const Metric: FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="min-w-0">
    <p className="text-[10px] leading-[1.25] text-muted-foreground">{label}</p>
    <p className="mt-0.5 text-[14px] font-semibold tabular-nums text-foreground">{value}</p>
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
      className="relative w-full rounded-2xl bg-background p-4 pr-7 text-left shadow-sm active:bg-muted"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 text-scroll text-[15px] font-semibold text-foreground">
          {group.requestedModel ?? '未知模型'}
        </span>
        <span className="max-w-[45%] shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {providerName}
        </span>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 text-left">
        <Metric label="首可见输出 P50/P95" value={formatMsRange(group.metrics.firstOutput)} />
        <Metric label="输出速度" value={formatSpeed(group.metrics.visibleTokensPerSecond)} />
        <Metric label="请求总时长 P50/P95" value={formatMsRange(group.metrics.requestTotal)} />
      </div>
      <p className="mt-3 text-scroll text-[11.5px] text-muted-foreground">
        请求 {group.requests} · 成功率 {formatPercent(group.successRate)} · 首字延迟 P50/P95{' '}
        {formatMsRange(group.firstModelEvent)}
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
            subtitle={`按输出速度排序 · 前 ${Math.min(DEFAULT_VISIBLE, models.length)}（共 ${models.length}）`}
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
