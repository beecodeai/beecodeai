import { Loader2 } from 'lucide-react'
import type { FC } from 'react'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { errorClassLabel, formatClock, formatMs, OUTCOME_LABELS, PROXY_LABELS } from './format'

const FilterChip: FC<{ active: boolean; onClick: () => void; children: string }> = ({
  active,
  onClick,
  children,
}) => (
  <button
    type="button"
    onClick={onClick}
    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
      active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
    }`}
  >
    {children}
  </button>
)

export const RequestList: FC = () => {
  const records = useModelPerformanceStore((state) => state.records)
  const recordsTotal = useModelPerformanceStore((state) => state.recordsTotal)
  const recordsOffset = useModelPerformanceStore((state) => state.recordsOffset)
  const recordsLoadingMore = useModelPerformanceStore((state) => state.recordsLoadingMore)
  const loading = useModelPerformanceStore((state) => state.loading)
  const otherRequests = useModelPerformanceStore(
    (state) => state.summary?.totals.otherRequests ?? 0,
  )
  const problemOnly = useModelPerformanceStore((state) => state.problemOnly)
  const modelOnly = useModelPerformanceStore((state) => state.modelOnly)
  const setProblemOnly = useModelPerformanceStore((state) => state.setProblemOnly)
  const setModelOnly = useModelPerformanceStore((state) => state.setModelOnly)
  const loadMore = useModelPerformanceStore((state) => state.loadMore)
  const openRecord = useModelPerformanceStore((state) => state.openRecord)

  const subtitleParts = [problemOnly ? '只看问题' : null, `共 ${recordsTotal} 条`].filter(
    (part): part is string => part !== null,
  )
  if (modelOnly) {
    if (otherRequests > 0) subtitleParts.push(`另有非模型 ${otherRequests} 条`)
  } else {
    subtitleParts.push('含非模型')
  }
  const canLoadMore = recordsOffset < recordsTotal

  return (
    <section>
      <SectionLabel title="请求列表" subtitle={subtitleParts.join(' · ')} />
      <div className="mb-2 flex flex-wrap gap-2">
        <FilterChip active={problemOnly} onClick={() => setProblemOnly(!problemOnly)}>
          只看问题
        </FilterChip>
        <FilterChip active={!modelOnly} onClick={() => setModelOnly(!modelOnly)}>
          含非模型
        </FilterChip>
      </div>
      <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
        {records.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            {loading ? '正在筛选…' : '没有符合条件的请求'}
          </p>
        ) : (
          records.map((record) => {
            const errorText = errorClassLabel(record.errorClass)
            return (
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
                    {record.endpointClass === 'other'
                      ? ''
                      : `${OUTCOME_LABELS[record.outcome]}${errorText ? ` · ${errorText}` : ''} · `}
                    {PROXY_LABELS[record.proxyMode]} · {formatClock(record.startedAt)}
                  </span>
                </span>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                  {formatMs(record.totalMs)}
                </span>
              </button>
            )
          })
        )}
      </div>
      {canLoadMore && (
        <button
          type="button"
          disabled={recordsLoadingMore || loading}
          onClick={() => void loadMore()}
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-2xl bg-background py-2.5 text-sm font-medium text-foreground shadow-sm disabled:opacity-60"
        >
          {recordsLoadingMore && <Loader2 size={14} className="animate-spin" />}
          加载更多
        </button>
      )}
    </section>
  )
}
