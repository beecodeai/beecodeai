import { type FC, useEffect, useState } from 'react'
import { useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { errorText } from '@/lib/sdk'
import type { PerformanceRecord, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { getClient } from '@/services/agent-client'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { useProviderStore } from '@/services/provider-store'
import { DataCompletenessNotice } from './data-completeness'
import {
  cacheHitRate,
  errorClassLabel,
  formatBytes,
  formatClock,
  formatMs,
  formatPercent,
  formatSpeed,
  formatTokens,
  OUTCOME_LABELS,
  PROXY_LABELS,
} from './format'
import { RequestDetailDrawer } from './request-detail'

const Stat: FC<{ label: string; value: string; sub: string }> = ({ label, value, sub }) => (
  <div className="rounded-2xl bg-background p-4 shadow-sm">
    <p className="text-xs text-muted-foreground">{label}</p>
    <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">{value}</p>
    <p className="mt-1 text-[11px] text-muted-foreground">{sub}</p>
  </div>
)

const BreakdownRow: FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex items-center justify-between border-b border-border px-4 py-2.5 last:border-b-0">
    <span className="text-sm text-foreground">{label}</span>
    <span className="text-sm tabular-nums text-muted-foreground">{value}</span>
  </div>
)

export const PerformanceModelDetail: FC = () => {
  const params = useParams()
  const decoded = decodeURIComponent(params.modelKey ?? '')
  const computerId = useModelPerformanceStore((state) => state.computerId)
  const days = useModelPerformanceStore((state) => state.days)
  const providers = useProviderStore((state) => state.providers)
  const [summary, setSummary] = useState<PerformanceSummary | null>(null)
  const [problems, setProblems] = useState<PerformanceRecord[]>([])
  const [selected, setSelected] = useState<PerformanceRecord | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const providerId = Number(decoded.split('|')[0])
  const requestedModel = decoded.split('|').slice(1).join('|')
  const providerName =
    providers.find((provider) => provider.id === providerId)?.name ?? `#${providerId}`

  useEffect(() => {
    if (!computerId || !decoded) return
    let cancelled = false
    const load = async () => {
      setLoading(true)
      setError(null)
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const until = Date.now()
        const since = until - days * 24 * 60 * 60 * 1000
        const [nextSummary, nextProblems] = await Promise.all([
          client.modelPerformance.summary({
            computerId,
            since,
            until,
            modelKey: decoded,
            bucket: days === 1 ? 'hour' : 'day',
          }),
          client.modelPerformance.list({
            computerId,
            since,
            until,
            modelKey: decoded,
            order: 'impact',
            limit: 5,
            modelOnly: true,
          }),
        ])
        if (cancelled) return
        setSummary(nextSummary)
        setProblems(nextProblems.items)
      } catch (caught) {
        if (!cancelled) setError(errorText(caught))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [computerId, days, decoded])

  const inputTokens = summary?.byModel.reduce((sum, model) => sum + model.inputTokens, 0) ?? 0
  const outputTokens = summary?.byModel.reduce((sum, model) => sum + model.outputTokens, 0) ?? 0
  const cacheReadTokens =
    summary?.byModel.reduce((sum, model) => sum + model.cacheReadTokens, 0) ?? 0
  const hitRate = cacheHitRate(cacheReadTokens, inputTokens)
  const trend = summary?.trend ?? []
  const trendMax = Math.max(1, ...trend.map((bucket) => bucket.firstModelEventP95 ?? 0))

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="模型详情" backButton="/performance" />
      <div
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(var(--safe-area-bottom) + 24px)' }}
      >
        <div className="space-y-4 px-4 pt-4">
          <div className="rounded-2xl bg-background p-4 shadow-sm">
            <p className="break-words text-base font-semibold text-foreground">
              {requestedModel || '未知模型'}
            </p>
            <p className="mt-0.5 break-words text-xs text-muted-foreground">{providerName}</p>
          </div>

          {loading && !summary && (
            <p className="py-8 text-center text-sm text-muted-foreground">正在读取…</p>
          )}
          {error && (
            <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
              {error}
            </div>
          )}

          {summary && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Stat
                  label="首字延迟 P95"
                  value={formatMs(summary.firstModelEvent.p95)}
                  sub={`P50 ${formatMs(summary.firstModelEvent.p50)} · P99 ${formatMs(summary.firstModelEvent.p99)} · 样本 ${summary.firstModelEvent.sampleCount}`}
                />
                <Stat
                  label="输出速度"
                  value={formatSpeed(summary.outputSpeed.tokensPerSecond)}
                  sub={`样本 ${summary.outputSpeed.sampleCount}`}
                />
                <Stat
                  label="成功率"
                  value={formatPercent(summary.totals.successRate)}
                  sub={
                    summary.totals.cancelled > 0
                      ? `完成 ${summary.totals.completed} · 客户端中断 ${summary.totals.cancelled}（不计入成功率）`
                      : `完成 ${summary.totals.completed} / ${summary.totals.requests}`
                  }
                />
                <Stat
                  label="请求数"
                  value={String(summary.totals.requests)}
                  sub={`未完成 ${Math.max(0, summary.totals.requests - summary.totals.completed)}`}
                />
              </div>

              <section>
                <SectionLabel
                  title="首字延迟趋势"
                  subtitle={days === 1 ? 'P95 · 按小时' : 'P95 · 按天'}
                />
                <div className="rounded-2xl bg-background px-4 py-4 shadow-sm">
                  {trend.length === 0 ? (
                    <p className="py-6 text-center text-sm text-muted-foreground">
                      没有可用的趋势数据
                    </p>
                  ) : (
                    <>
                      <div className="flex h-24 items-end gap-[3px]">
                        {trend.map((bucket) => (
                          <div
                            key={bucket.bucketStart}
                            className="min-w-0 flex-1 rounded-t bg-primary"
                            style={{
                              height: `${((bucket.firstModelEventP95 ?? 0) / trendMax) * 100}%`,
                              minHeight: bucket.firstModelEventP95 ? 2 : 0,
                            }}
                          />
                        ))}
                      </div>
                      <div className="mt-2 flex justify-between text-[10.5px] text-muted-foreground">
                        <span>{formatClock(trend[0].bucketStart)}</span>
                        <span>{formatClock(trend[trend.length - 1].bucketStart)}</span>
                      </div>
                    </>
                  )}
                </div>
              </section>

              <section>
                <SectionLabel title="按 Runtime" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {summary.byRuntime.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有数据</p>
                  ) : (
                    summary.byRuntime.map((group) => (
                      <BreakdownRow
                        key={group.key}
                        label={group.runtimeType ?? group.key}
                        value={`${formatMs(group.firstModelEvent.p95)} · ${group.requests} 次`}
                      />
                    ))
                  )}
                </div>
              </section>

              <section>
                <SectionLabel title="按代理" subtitle="按系统 HTTP 代理设置" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {summary.byProxy.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有数据</p>
                  ) : (
                    summary.byProxy.map((group) => (
                      <BreakdownRow
                        key={group.key}
                        label={group.proxyMode ? PROXY_LABELS[group.proxyMode] : '—'}
                        value={`${formatMs(group.firstModelEvent.p95)} · ${group.requests} 次`}
                      />
                    ))
                  )}
                </div>
              </section>

              <section>
                <SectionLabel
                  title="非完成结果分布"
                  subtitle={`共 ${summary.problemBreakdown.reduce((sum, item) => sum + item.count, 0)} 次`}
                />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {summary.problemBreakdown.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                      没有非完成请求
                    </p>
                  ) : (
                    summary.problemBreakdown.map((item) => (
                      <BreakdownRow
                        key={`${item.outcome}|${item.errorClass ?? ''}`}
                        label={`${OUTCOME_LABELS[item.outcome]}${errorClassLabel(item.errorClass) ? ` · ${errorClassLabel(item.errorClass)}` : ''}`}
                        value={String(item.count)}
                      />
                    ))
                  )}
                </div>
              </section>

              <section>
                <SectionLabel title="Token 与流量" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  <BreakdownRow label="输入 tokens" value={formatTokens(inputTokens)} />
                  <BreakdownRow label="输出 tokens" value={formatTokens(outputTokens)} />
                  <BreakdownRow
                    label="缓存读 tokens"
                    value={`${formatTokens(cacheReadTokens)}${hitRate !== null ? ` · 命中 ${formatPercent(hitRate)}` : ''}`}
                  />
                  <BreakdownRow
                    label="上行 / 下行"
                    value={`${formatBytes(summary.traffic.requestBytes + summary.traffic.requestHeaderBytes)} / ${formatBytes(summary.traffic.responseBytes + summary.traffic.responseHeaderBytes)}`}
                  />
                </div>
              </section>

              <section>
                <SectionLabel
                  title="异常样本"
                  subtitle={problems.length > 0 ? '按影响排序 · 最多 5 条' : undefined}
                />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {problems.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                      没有异常请求
                    </p>
                  ) : (
                    problems.map((record) => (
                      <button
                        key={record.id}
                        type="button"
                        onClick={() => setSelected(record)}
                        className="flex w-full items-center justify-between border-b border-border px-4 py-2.5 text-left last:border-b-0 active:bg-muted"
                      >
                        <span className="min-w-0 truncate text-sm text-foreground">
                          {formatClock(record.startedAt)} · {OUTCOME_LABELS[record.outcome]}
                          {errorClassLabel(record.errorClass)
                            ? ` · ${errorClassLabel(record.errorClass)}`
                            : ''}
                          {record.httpStatus ? ` · HTTP ${record.httpStatus}` : ''}
                        </span>
                        <span className="ml-3 shrink-0 text-sm tabular-nums text-muted-foreground">
                          {formatMs(record.totalMs)}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </section>

              <DataCompletenessNotice totals={summary.totals} />
            </>
          )}
        </div>
      </div>

      <RequestDetailDrawer record={selected} onClose={() => setSelected(null)} />
    </PageLayout>
  )
}
