import type { FC } from 'react'
import { SectionLabel } from '@/pages/usage/components/SectionLabel'
import { useModelObservationStore } from '@/services/model-observation-store'
import { formatClock, formatMs, OUTCOME_LABELS, PROXY_LABELS } from './format'

export const ProblemRequests: FC = () => {
  const problems = useModelObservationStore((state) => state.problems)
  if (problems.length === 0) return null
  return (
    <section>
      <SectionLabel title="问题请求" subtitle="按影响排序" />
      <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
        {problems.map((record) => (
          <div
            key={record.observationId}
            className="border-b border-border px-4 py-3 last:border-b-0"
          >
            <div className="flex items-center justify-between gap-3">
              <span className="truncate text-sm font-medium text-foreground">
                {record.requestedModel ?? '未知模型'}
              </span>
              <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                {formatMs(record.totalMs)}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {OUTCOME_LABELS[record.outcome]}
              {record.httpStatus ? ` · HTTP ${record.httpStatus}` : ''} ·{' '}
              {PROXY_LABELS[record.proxyMode]} · {formatClock(record.startedAt)}
            </p>
          </div>
        ))}
      </div>
    </section>
  )
}
