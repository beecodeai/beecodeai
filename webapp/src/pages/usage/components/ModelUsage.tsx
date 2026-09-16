import type { FC } from 'react'
import { cn } from '@/lib/utils'
import type { UsageModelWithSource } from '../usage-format'
import { formatPercent, formatTokens } from '../usage-format'
import { SOURCE_LABELS } from '../usage-labels'

interface ModelUsageProps {
  models: UsageModelWithSource[]
}

/**
 * 模型用量：跨 Runtime 全局按总 Token 降序，同名模型不合并，来源用标签区分。
 */
export const ModelUsage: FC<ModelUsageProps> = ({ models }) => {
  if (models.length === 0) {
    return (
      <p className="rounded-2xl bg-background px-4 py-8 text-center text-sm text-muted-foreground shadow-sm">
        没有可用的模型数据
      </p>
    )
  }

  const max = models.reduce((value, model) => Math.max(value, model.totalTokens), 0)

  return (
    <div className="overflow-hidden rounded-2xl bg-background shadow-sm">
      {models.map((model, index) => (
        <div
          key={`${model.source}:${model.model}`}
          className={cn('px-4 py-3', index > 0 && 'border-t border-border')}
        >
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 truncate text-sm font-semibold text-foreground">
              {model.model}
            </span>
            <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              {SOURCE_LABELS[model.source]}
            </span>
            <span className="ml-auto shrink-0 text-[15px] font-bold tabular-nums text-foreground">
              {formatTokens(model.totalTokens)}
            </span>
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary"
              style={{
                width: `${max > 0 ? (model.totalTokens / max) * 100 : 0}%`,
                minWidth: model.totalTokens > 0 ? 3 : 0,
              }}
            />
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            缓存命中 {formatPercent(model.cacheHitRate)}
          </p>
        </div>
      ))}
    </div>
  )
}
