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
import {
  errorClassLabel,
  formatMs,
  formatPercent,
  formatSpeed,
  formatTokens,
  OUTCOME_LABELS,
  PROXY_LABELS,
} from './format'

function StageBreakdown({ record }: { record: PerformanceRecord }) {
  const stages: Array<{ label: string; value: number | null; from: number }> = [
    { label: '响应头', value: record.upstreamHeadersMs, from: 0 },
    {
      label: '首字节',
      value:
        record.firstBodyByteMs !== null && record.upstreamHeadersMs !== null
          ? record.firstBodyByteMs - record.upstreamHeadersMs
          : null,
      from: record.upstreamHeadersMs ?? 0,
    },
    {
      label: '首字',
      value:
        record.firstModelEventMs !== null && record.firstBodyByteMs !== null
          ? record.firstModelEventMs - record.firstBodyByteMs
          : null,
      from: record.firstBodyByteMs ?? 0,
    },
    {
      label: '生成',
      value:
        record.totalMs !== null && record.firstModelEventMs !== null
          ? record.totalMs - record.firstModelEventMs
          : null,
      from: record.firstModelEventMs ?? 0,
    },
  ]
  const total = record.totalMs ?? 0
  return (
    <div className="rounded-2xl bg-background p-4 shadow-sm">
      <div className="flex h-3 overflow-hidden rounded-full bg-muted">
        {stages.map((stage) => (
          <div
            key={stage.label}
            className="h-full bg-primary/70"
            style={{ width: total > 0 && stage.value ? `${(stage.value / total) * 100}%` : 0 }}
          />
        ))}
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1">
        {stages.map((stage) => (
          <div key={stage.label}>
            <p className="text-[10.5px] text-muted-foreground">{stage.label}</p>
            <p className="text-[11.5px] font-medium tabular-nums text-foreground">
              {formatMs(stage.value)}
            </p>
          </div>
        ))}
      </div>
      <p className="mt-2 text-[10.5px] leading-4 text-muted-foreground">
        首字延迟 = 首个有效模型输出（含思考/工具调用）；非流式以首字节近似。
      </p>
    </div>
  )
}

export const PerformanceModelDetail: FC = () => {
  const params = useParams()
  const decoded = decodeURIComponent(params.modelKey ?? '')
  const computerId = useModelPerformanceStore((state) => state.computerId)
  const days = useModelPerformanceStore((state) => state.days)
  const providers = useProviderStore((state) => state.providers)
  const [summary, setSummary] = useState<PerformanceSummary | null>(null)
  const [problems, setProblems] = useState<PerformanceRecord[]>([])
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
        const [nextSummary, nextList] = await Promise.all([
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
          }),
        ])
        if (cancelled) return
        setSummary(nextSummary)
        setProblems(nextList.items)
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

  const sample = problems.find((record) => record.outcome === 'completed') ?? problems[0]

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
                <div className="rounded-2xl bg-background p-4 shadow-sm">
                  <p className="text-xs text-muted-foreground">成功率</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                    {formatPercent(summary.totals.successRate)}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {summary.totals.completed}/{summary.totals.requests} · 中断{' '}
                    {summary.totals.cancelled}
                  </p>
                </div>
                <div className="rounded-2xl bg-background p-4 shadow-sm">
                  <p className="text-xs text-muted-foreground">首字延迟 P95</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                    {formatMs(summary.firstModelEvent.p95)}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    P50 {formatMs(summary.firstModelEvent.p50)} · 样本{' '}
                    {summary.firstModelEvent.sampleCount}
                  </p>
                </div>
                <div className="rounded-2xl bg-background p-4 shadow-sm">
                  <p className="text-xs text-muted-foreground">输出速度</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                    {formatSpeed(summary.outputSpeed.tokensPerSecond)}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    样本 {summary.outputSpeed.sampleCount}
                  </p>
                </div>
                <div className="rounded-2xl bg-background p-4 shadow-sm">
                  <p className="text-xs text-muted-foreground">输出 tokens</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                    {formatTokens(
                      summary.byModel.reduce((sum, model) => sum + model.outputTokens, 0),
                    )}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    缓存读{' '}
                    {formatTokens(
                      summary.byModel.reduce((sum, model) => sum + model.cacheReadTokens, 0),
                    )}
                  </p>
                </div>
              </div>

              <section>
                <SectionLabel title="阶段拆分" subtitle={sample ? '一条真实请求样本' : undefined} />
                {sample ? (
                  <StageBreakdown record={sample} />
                ) : (
                  <p className="rounded-2xl bg-background px-4 py-8 text-center text-sm text-muted-foreground shadow-sm">
                    没有可用的请求样本
                  </p>
                )}
              </section>

              <section>
                <SectionLabel title="按 Runtime" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {summary.byRuntime.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有数据</p>
                  ) : (
                    summary.byRuntime.map((group) => (
                      <div
                        key={group.key}
                        className="flex items-center justify-between border-b border-border px-4 py-2.5 last:border-b-0"
                      >
                        <span className="text-sm text-foreground">
                          {group.runtimeType ?? group.key}
                        </span>
                        <span className="text-sm tabular-nums text-muted-foreground">
                          {formatMs(group.firstModelEvent.p95)} · {group.requests} 次
                        </span>
                      </div>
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
                      <div
                        key={group.key}
                        className="flex items-center justify-between border-b border-border px-4 py-2.5 last:border-b-0"
                      >
                        <span className="text-sm text-foreground">
                          {group.proxyMode ? PROXY_LABELS[group.proxyMode] : '—'}
                        </span>
                        <span className="text-sm tabular-nums text-muted-foreground">
                          {formatMs(group.firstModelEvent.p95)} · {group.requests} 次
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </section>

              <section>
                <SectionLabel title="问题请求" subtitle="按影响排序" />
                <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
                  {problems.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                      没有失败请求
                    </p>
                  ) : (
                    problems.map((record) => (
                      <div
                        key={record.id}
                        className="border-b border-border px-4 py-2.5 last:border-b-0"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-sm text-foreground">
                            {OUTCOME_LABELS[record.outcome]}
                            {errorClassLabel(record.errorClass)
                              ? ` · ${errorClassLabel(record.errorClass)}`
                              : ''}
                            {record.httpStatus ? ` · HTTP ${record.httpStatus}` : ''}
                          </span>
                          <span className="text-sm tabular-nums text-muted-foreground">
                            {formatMs(record.totalMs)}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </PageLayout>
  )
}
