import type { FC } from 'react'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useProviderStore } from '@/services/provider-store'
import { formatBytes, formatClock, formatPercent } from './format'

interface ProviderTraffic {
  providerId: number | null
  up: number
  down: number
  requests: number
}

function groupByProvider(summary: PerformanceSummary): ProviderTraffic[] {
  const map = new Map<string, ProviderTraffic>()
  for (const model of summary.byModel) {
    const key = String(model.providerId ?? '')
    const current = map.get(key) ?? { providerId: model.providerId, up: 0, down: 0, requests: 0 }
    current.up += model.requestBytes
    current.down += model.responseBytes
    current.requests += model.requests
    map.set(key, current)
  }
  return [...map.values()].sort((a, b) => b.up - a.up)
}

export const TrafficView: FC<{ summary: PerformanceSummary }> = ({ summary }) => {
  const providers = useProviderStore((state) => state.providers)
  const providerName = (id: number | null) =>
    id === null ? '—' : (providers.find((provider) => provider.id === id)?.name ?? `#${id}`)

  const groups = groupByProvider(summary)
  const totalUp = summary.traffic.requestBytes + summary.traffic.requestHeaderBytes
  const totalDown = summary.traffic.responseBytes + summary.traffic.responseHeaderBytes
  const top = groups[0]
  const topShare = totalUp > 0 && top ? top.up / totalUp : 0
  const trendMax = Math.max(1, ...summary.trend.map((bucket) => bucket.requests))
  const compression = Object.entries(summary.compression)
    .sort((a, b) => b[1] - a[1])
    .map(([kind, count]) => `${kind} ${count}`)
    .join(' · ')

  return (
    <div className="animate-page-enter space-y-5">
      <div className="rounded-2xl bg-background p-4 shadow-sm">
        <p className="break-words text-sm font-medium text-foreground">
          {top
            ? `流量主要来自 ${providerName(top.providerId)}（占上行 ${formatPercent(topShare)}）`
            : '暂无流量数据'}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          上行 {formatBytes(totalUp)} / 下行 {formatBytes(totalDown)}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-background p-4 shadow-sm">
          <p className="text-xs text-muted-foreground">上行</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {formatBytes(totalUp)}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            平均 {formatBytes(summary.traffic.averageRequestBytes)}
          </p>
        </div>
        <div className="rounded-2xl bg-background p-4 shadow-sm">
          <p className="text-xs text-muted-foreground">下行</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {formatBytes(totalDown)}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">压缩 {compression || '—'}</p>
        </div>
      </div>

      <section>
        <SectionLabel title="按 Provider" subtitle="条长 = 占上行比例" />
        <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
          {groups.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              没有可用的流量数据
            </p>
          ) : (
            groups.map((group) => (
              <div
                key={String(group.providerId)}
                className="border-b border-border px-4 py-3 last:border-b-0"
              >
                <div className="flex items-center justify-between">
                  <span className="min-w-0 truncate text-sm font-medium text-foreground">
                    {providerName(group.providerId)}
                  </span>
                  <span className="ml-3 shrink-0 text-sm font-semibold tabular-nums text-foreground">
                    {formatBytes(group.up + group.down)}
                  </span>
                </div>
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{
                      width: `${totalUp > 0 ? (group.up / totalUp) * 100 : 0}%`,
                      minWidth: group.up > 0 ? 3 : 0,
                    }}
                  />
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  上行 {formatBytes(group.up)} · 下行 {formatBytes(group.down)} · {group.requests}{' '}
                  次
                </p>
              </div>
            ))
          )}
        </div>
      </section>

      <section>
        <SectionLabel title="按时间" subtitle="请求数" />
        <div className="rounded-2xl bg-background px-4 py-3 shadow-sm">
          {summary.trend.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">没有可用的趋势数据</p>
          ) : (
            summary.trend.map((bucket) => (
              <div key={bucket.bucketStart} className="flex items-center gap-2.5 py-1.5">
                <span className="w-16 shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {formatClock(bucket.bucketStart)}
                </span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{
                      width: `${(bucket.requests / trendMax) * 100}%`,
                      minWidth: bucket.requests > 0 ? 3 : 0,
                    }}
                  />
                </div>
                <span className="w-10 shrink-0 text-right text-[12px] font-semibold tabular-nums text-foreground">
                  {bucket.requests}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      <p className="px-1 text-[11px] leading-4 text-muted-foreground">
        流量口径：wire bytes = body 实传字节 + HTTP 头长度（只记长度、不存内容），压缩后。
      </p>
    </div>
  )
}
