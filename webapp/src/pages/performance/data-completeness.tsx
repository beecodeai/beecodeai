import type { FC } from 'react'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'

/**
 * 数据完整性提示：仅在观测有缺口时出现。
 * dropped = 写观测库失败条数（重启归零）；observeFailures = 无法语义观测的响应数。
 */
export const DataCompletenessNotice: FC<{ totals: PerformanceSummary['totals'] }> = ({
  totals,
}) => {
  if (totals.dropped <= 0 && totals.observeFailures <= 0) return null
  const parts: string[] = []
  if (totals.dropped > 0) parts.push(`丢弃 ${totals.dropped} 条`)
  if (totals.observeFailures > 0) parts.push(`无法观测 ${totals.observeFailures} 条`)
  return (
    <div className="rounded-2xl bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">
      {parts.join(' / ')}，统计可能不完整
    </div>
  )
}
