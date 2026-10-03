import type { FC } from 'react'
import { useNavigate } from 'react-router'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useProviderStore } from '@/services/provider-store'
import { formatClock, formatMs, formatPercent, formatSpeed, formatTokens } from './format'

export function buildSpeedBanner(summary: PerformanceSummary): string {
  const { totals, firstModelEvent } = summary
  const failures = Math.max(0, totals.requests - totals.completed - totals.cancelled)
  const failureRate = totals.requests > 0 ? failures / totals.requests : 0
  if (failureRate > 0.02) return `失败率 ${formatPercent(failureRate)} 偏高（${failures} 次失败）`
  if (firstModelEvent.p95 !== null && firstModelEvent.p95 > 3000)
    return `首字延迟 P95 ${formatMs(firstModelEvent.p95)}，偏慢`
  return '整体正常'
}

export const SpeedView: FC<{ summary: PerformanceSummary }> = ({ summary }) => {
  const navigate = useNavigate()
  const providers = useProviderStore((state) => state.providers)
  const providerName = (id: number | null) =>
    id === null ? '—' : (providers.find((provider) => provider.id === id)?.name ?? `#${id}`)

  const { totals, firstModelEvent, outputSpeed, trend, byModel } = summary
  const models = [...byModel].sort(
    (a, b) => (b.firstModelEvent.p95 ?? -1) - (a.firstModelEvent.p95 ?? -1),
  )
  const trendMax = Math.max(1, ...trend.map((bucket) => bucket.firstModelEventP95 ?? 0))
  const outputTotal = byModel.reduce((sum, model) => sum + model.outputTokens, 0)

  return (
    <div className="animate-page-enter space-y-5">
      <div className="rounded-2xl bg-background p-4 shadow-sm">
        <p className="text-sm font-medium text-foreground">{buildSpeedBanner(summary)}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          统计 {totals.requests} 次请求 · 本次启动以来丢弃 {totals.dropped} 条
          {totals.observeFailures > 0 ? ` · 无法观测 ${totals.observeFailures} 条` : ''}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-background p-4 shadow-sm">
          <p className="text-xs text-muted-foreground">首字延迟</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {formatMs(firstModelEvent.p95)}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            P95 · P50 {formatMs(firstModelEvent.p50)} · 样本 {firstModelEvent.sampleCount}
          </p>
        </div>
        <div className="rounded-2xl bg-background p-4 shadow-sm">
          <p className="text-xs text-muted-foreground">输出速度</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {formatSpeed(outputSpeed.tokensPerSecond)}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">样本 {outputSpeed.sampleCount}</p>
        </div>
      </div>

      <div className="flex items-center justify-between rounded-2xl bg-background px-4 py-2.5 text-xs text-muted-foreground shadow-sm">
        <span>请求 {totals.requests}</span>
        <span>成功率 {formatPercent(totals.successRate)}</span>
        <span>输出 {formatTokens(outputTotal)}</span>
      </div>

      <section>
        <SectionLabel title="按时间" subtitle="首字延迟 P95" />
        <div className="rounded-2xl bg-background px-4 py-3 shadow-sm">
          {trend.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">没有可用的趋势数据</p>
          ) : (
            trend.map((bucket) => (
              <div key={bucket.bucketStart} className="flex items-center gap-2.5 py-1.5">
                <span className="w-16 shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {formatClock(bucket.bucketStart)}
                </span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{
                      width: `${((bucket.firstModelEventP95 ?? 0) / trendMax) * 100}%`,
                      minWidth: bucket.firstModelEventP95 ? 3 : 0,
                    }}
                  />
                </div>
                <span className="w-14 shrink-0 text-right text-[12px] font-semibold tabular-nums text-foreground">
                  {formatMs(bucket.firstModelEventP95)}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      <section>
        <SectionLabel title="按模型" subtitle={`${models.length} 个`} />
        <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
          {models.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              没有可用的模型数据
            </p>
          ) : (
            models.map((model) => (
              <button
                key={model.key}
                type="button"
                onClick={() => navigate(`/performance/models/${encodeURIComponent(model.key)}`)}
                className="flex w-full items-center justify-between border-b border-border px-4 py-3 text-left last:border-b-0 active:bg-muted"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {model.requestedModel ?? '未知模型'}
                  </p>
                  <p className="mt-0.5 flex items-center text-[11px] text-muted-foreground">
                    <span className="min-w-0 truncate">{providerName(model.providerId)}</span>
                    <span className="ml-1 shrink-0">
                      · {model.requests} 次 · 成功 {formatPercent(model.successRate)}
                    </span>
                  </p>
                </div>
                <div className="ml-3 shrink-0 text-right">
                  <p className="text-sm font-semibold tabular-nums text-foreground">
                    {formatMs(model.firstModelEvent.p95)}
                  </p>
                  <p className="text-[11px] text-muted-foreground">P95 首字</p>
                </div>
              </button>
            ))
          )}
        </div>
      </section>
    </div>
  )
}
