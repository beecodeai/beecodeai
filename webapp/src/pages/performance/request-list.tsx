import type { FC } from 'react'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { formatClock, formatMs, OUTCOME_LABELS, PROXY_LABELS } from './format'

export const RequestList: FC = () => {
  const records = useModelPerformanceStore((state) => state.records)
  const recordsTotal = useModelPerformanceStore((state) => state.recordsTotal)
  const otherRequests = useModelPerformanceStore(
    (state) => state.summary?.totals.otherRequests ?? 0,
  )
  const openRecord = useModelPerformanceStore((state) => state.openRecord)
  if (records.length === 0) return null
  return (
    <section>
      <SectionLabel
        title="请求列表"
        subtitle={`共 ${recordsTotal} 条（其中非模型 ${otherRequests}，不计入统计）`}
      />
      <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
        {records.map((record) => (
          <button
            key={record.id}
            type="button"
            onClick={() => openRecord(record)}
            className="flex w-full items-center justify-between gap-3 border-b border-border px-4 py-3 text-left last:border-b-0"
          >
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium text-foreground">
                {record.requestedModel ?? record.requestPath ?? '未知请求'}
              </span>
              <span className="mt-0.5 block text-[11px] text-muted-foreground">
                {record.endpointClass === 'other' && (
                  <span className="mr-1 rounded bg-muted px-1">非模型</span>
                )}
                {record.endpointClass === 'other' ? '' : `${OUTCOME_LABELS[record.outcome]} · `}
                {PROXY_LABELS[record.proxyMode]} · {formatClock(record.startedAt)}
              </span>
            </span>
            <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
              {formatMs(record.totalMs)}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}
