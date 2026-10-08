import type { FC } from 'react'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { errorClassLabel, formatClock, formatMs, OUTCOME_LABELS, PROXY_LABELS } from './format'

const FilterChip: FC<{
  active: boolean
  onClick: () => void
  children: string
}> = ({ active, onClick, children }) => (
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
  const loading = useModelPerformanceStore((state) => state.loading)
  const otherRequests = useModelPerformanceStore(
    (state) => state.summary?.totals.otherRequests ?? 0,
  )
  const problemOnly = useModelPerformanceStore((state) => state.problemOnly)
  const modelOnly = useModelPerformanceStore((state) => state.modelOnly)
  const setProblemOnly = useModelPerformanceStore((state) => state.setProblemOnly)
  const setModelOnly = useModelPerformanceStore((state) => state.setModelOnly)
  const openRecord = useModelPerformanceStore((state) => state.openRecord)

  // 副标题跟随筛选与排序，避免只看问题时仍写「最近」。
  const subtitleParts = [
    problemOnly ? '按影响' : '最近',
    `${records.length} 条`,
    `共 ${recordsTotal} 条`,
  ]
  if (modelOnly && otherRequests > 0) subtitleParts.push(`另有非模型 ${otherRequests} 条`)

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
            let meta: string
            if (record.endpointClass === 'other') {
              meta = `非模型 · ${PROXY_LABELS[record.proxyMode]} · ${formatClock(record.startedAt)}`
            } else {
              meta = OUTCOME_LABELS[record.outcome]
              if (errorText) meta += ` · ${errorText}`
              meta += ` · ${PROXY_LABELS[record.proxyMode]} · ${formatClock(record.startedAt)}`
            }
            return (
              <button
                key={record.id}
                type="button"
                onClick={() => openRecord(record)}
                className="flex w-full items-center justify-between gap-3 border-b border-border px-4 py-3 text-left last:border-b-0 active:bg-muted"
              >
                <span className="min-w-0">
                  <span className="block text-scroll text-sm font-medium text-foreground">
                    {record.requestedModel ?? record.requestPath ?? '未知请求'}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">{meta}</span>
                </span>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                  {formatMs(record.totalMs)}
                </span>
              </button>
            )
          })
        )}
      </div>
    </section>
  )
}
