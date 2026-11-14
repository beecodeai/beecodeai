import { type FC, useEffect, useState } from 'react'
import { useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import { errorText } from '@/lib/sdk'
import type { PerformanceRecord, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { getClient } from '@/services/agent-client'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { useProviderStore } from '@/services/provider-store'
import { DataCompletenessNotice } from './data-completeness'
import {
  errorClassLabel,
  formatByteRange,
  formatBytes,
  formatClock,
  formatMs,
  formatMsRange,
  formatPercent,
  formatSpeed,
  formatTokenRange,
  formatTokens,
  outcomeLabel,
} from './format'
import { RequestDetailDrawer } from './request-detail'

const MetricCell: FC<{ label: string; value: string; large?: boolean }> = ({
  label,
  value,
  large = false,
}) => (
  <div className="min-w-0 px-1 text-center">
    <p className="truncate text-[10px] text-muted-foreground">{label}</p>
    <p
      className={`mt-1 whitespace-nowrap font-semibold tabular-nums text-foreground ${large ? 'text-[17px]' : 'text-[13px]'}`}
    >
      {value}
    </p>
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
        if (!client) throw new Error('未连接服务器')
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
            problemOnly: true,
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

  const trend = summary?.trend ?? []
  const trendMax = Math.max(1, ...trend.map((bucket) => bucket.firstOutputP50 ?? 0))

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
              <div className="rounded-2xl bg-background p-4 shadow-sm">
                <div className="grid grid-cols-3 gap-y-4">
                  <MetricCell
                    large
                    label="首可见输出 P50/P95"
                    value={formatMsRange(summary.metrics.firstOutput)}
                  />
                  <MetricCell
                    large
                    label="输出速度"
                    value={formatSpeed(summary.metrics.visibleTokensPerSecond)}
                  />
                  <MetricCell
                    large
                    label="请求总时长 P50/P95"
                    value={formatMsRange(summary.metrics.requestTotal)}
                  />
                  <MetricCell
                    label="首字延迟 P50/P95"
                    value={formatMsRange(summary.firstModelEvent)}
                  />
                  <MetricCell
                    label="请求发出 P50/P95"
                    value={formatMsRange(summary.metrics.requestBodySent)}
                  />
                  <MetricCell
                    label="请求数 / 成功率"
                    value={`${summary.totals.requests} · ${formatPercent(summary.totals.successRate)}`}
                  />
                  <MetricCell
                    label="可见 tokens P50/P95"
                    value={formatTokenRange(summary.metrics.visibleTokens)}
                  />
                  <MetricCell
                    label="思考 tokens P50/P95"
                    value={formatTokenRange(summary.metrics.thinkingTokens)}
                  />
                  <MetricCell
                    label="思考占比"
                    value={formatPercent(summary.metrics.thinkingShare)}
                  />
                  <MetricCell
                    label="输入 Tokens P50/P95"
                    value={formatTokenRange(summary.metrics.inputTokens)}
                  />
                  <MetricCell
                    label="请求体 P50/P95"
                    value={formatByteRange(summary.metrics.requestSize)}
                  />
                  <MetricCell
                    label="缓存命中"
                    value={formatPercent(summary.metrics.cacheHitRate)}
                  />
                </div>
              </div>

              <section>
                <SectionLabel
                  title="首可见输出 P50 趋势"
                  subtitle={days === 1 ? '按小时' : '按天'}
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
                            className="min-w-0 max-w-[28px] flex-1 rounded-t bg-primary"
                            style={{
                              height: `${((bucket.firstOutputP50 ?? 0) / trendMax) * 100}%`,
                              minHeight: bucket.firstOutputP50 ? 2 : 0,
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
                <SectionLabel title="按编程引擎" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {summary.byRuntime.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有数据</p>
                  ) : (
                    summary.byRuntime.map((group) => (
                      <BreakdownRow
                        key={group.key}
                        label={getRuntimeLabel(group.runtimeType ?? group.key)}
                        value={`${formatMs(group.metrics.firstOutput.p50)} · ${group.requests} 次`}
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
                        label={`${outcomeLabel(item.outcome)}${errorClassLabel(item.errorClass) ? ` · ${errorClassLabel(item.errorClass)}` : ''}`}
                        value={String(item.count)}
                      />
                    ))
                  )}
                </div>
              </section>

              <section>
                <SectionLabel title="Token 与流量" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  <BreakdownRow
                    label="输入 tokens"
                    value={formatTokens(summary.tokens.inputTokens)}
                  />
                  <BreakdownRow
                    label="思考 tokens（合计）"
                    value={formatTokens(summary.tokens.thinkingTokens)}
                  />
                  <BreakdownRow
                    label="可见 tokens（合计）"
                    value={formatTokens(summary.tokens.visibleTokens)}
                  />
                  <BreakdownRow
                    label="缓存读 tokens"
                    value={formatTokens(summary.tokens.cacheReadTokens)}
                  />
                  <BreakdownRow
                    label="上行 / 下行"
                    value={`${formatBytes(summary.traffic.requestBytes + summary.traffic.requestHeaderBytes)} / ${formatBytes(summary.traffic.responseBytes + summary.traffic.responseHeaderBytes)}`}
                  />
                </div>
              </section>

              {problems.length > 0 && (
                <section>
                  <SectionLabel title="异常样本" subtitle="按影响排序 · 最多 5 条" />
                  <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                    {problems.map((record) => (
                      <button
                        key={record.id}
                        type="button"
                        onClick={() => setSelected(record)}
                        className="flex w-full items-center justify-between border-b border-border px-4 py-2.5 text-left last:border-b-0 active:bg-muted"
                      >
                        <span className="min-w-0 truncate text-sm text-foreground">
                          {formatClock(record.startedAt)} · {outcomeLabel(record.outcome)}
                          {errorClassLabel(record.errorClass)
                            ? ` · ${errorClassLabel(record.errorClass)}`
                            : ''}
                          {record.httpStatus ? ` · HTTP ${record.httpStatus}` : ''}
                        </span>
                        <span className="ml-3 shrink-0 text-sm tabular-nums text-muted-foreground">
                          {formatMs(record.totalMs)}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              <DataCompletenessNotice totals={summary.totals} />
            </>
          )}
        </div>
      </div>

      <RequestDetailDrawer record={selected} onClose={() => setSelected(null)} />
    </PageLayout>
  )
}
