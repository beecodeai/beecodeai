/**
 * ContextUsageDetail — 上下文用量详情全屏弹窗
 *
 * 展示 token 用量的总体进度条、分类堆叠条形图和分类明细列表。
 */

import { BarChart3, Loader2, X } from 'lucide-react'
import { useEffect } from 'react'
import { cn } from '@/lib/utils'

export interface ContextCategory {
  name: string
  tokens: number
  color: string
}

export interface ContextUsageData {
  categories: ContextCategory[]
  totalTokens: number
  maxTokens: number
  percentage: number
}

export interface ContextUsageDetailProps {
  usage: ContextUsageData | null
  loading: boolean
  onClose: () => void
}

export function ContextUsageDetail({ usage, loading, onClose }: ContextUsageDetailProps) {
  // Prevent body scroll
  useEffect(() => {
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = ''
    }
  }, [])

  return (
    <div className="fixed inset-0 z-50 bg-background flex flex-col" onClick={onClose}>
      <div className="flex flex-col h-full" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b shrink-0">
          <div className="flex items-center gap-2">
            <BarChart3 size={18} className="text-primary" />
            <h3 className="text-base font-semibold">上下文用量</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-full hover:bg-muted active:bg-muted/80 transition-colors"
          >
            <X size={20} className="text-muted-foreground" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-auto px-4 py-4 space-y-6">
          {loading ? (
            <div className="flex items-center justify-center py-20 text-muted-foreground text-sm">
              <Loader2 size={20} className="animate-spin mr-2" />
              加载中...
            </div>
          ) : !usage ? (
            <div className="flex items-center justify-center py-20 text-muted-foreground text-sm">
              暂无用量数据
            </div>
          ) : (
            <UsageContent usage={usage} />
          )}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// UsageContent — extracted to keep the main component concise
// ---------------------------------------------------------------------------

function UsageContent({ usage }: { usage: ContextUsageData }) {
  return (
    <>
      {/* Overall usage bar */}
      <OverallBar
        totalTokens={usage.totalTokens}
        maxTokens={usage.maxTokens}
        percentage={usage.percentage}
      />

      {/* Stacked category bar */}
      {usage.categories.length > 0 && (
        <StackedBar categories={usage.categories} maxTokens={usage.maxTokens} />
      )}

      {/* Category breakdown */}
      {usage.categories.length > 0 && (
        <CategoryList categories={usage.categories} totalTokens={usage.totalTokens} />
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// OverallBar
// ---------------------------------------------------------------------------

function OverallBar({
  totalTokens,
  maxTokens,
  percentage,
}: {
  totalTokens: number
  maxTokens: number
  percentage: number
}) {
  const colorClass =
    percentage > 90 ? 'bg-red-500' : percentage > 70 ? 'bg-amber-500' : 'bg-primary'

  const textColorClass =
    percentage > 90 ? 'text-red-500' : percentage > 70 ? 'text-amber-500' : 'text-muted-foreground'

  return (
    <div>
      <div className="flex items-baseline justify-between mb-2">
        <span className="text-sm font-medium text-foreground">总用量</span>
        <span className="text-xs text-muted-foreground">
          {formatTokenCount(totalTokens)} / {formatTokenCount(maxTokens)} tokens
        </span>
      </div>
      <div className="h-3 bg-muted rounded-full overflow-hidden">
        <div
          className={cn('h-full rounded-full transition-all duration-500', colorClass)}
          style={{ width: `${Math.min(percentage, 100)}%` }}
        />
      </div>
      <div className="text-right mt-1">
        <span className={cn('text-xs font-medium', textColorClass)}>{percentage.toFixed(1)}%</span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// StackedBar
// ---------------------------------------------------------------------------

function StackedBar({
  categories,
  maxTokens,
}: {
  categories: ContextCategory[]
  maxTokens: number
}) {
  return (
    <div>
      <div className="text-sm font-medium text-foreground mb-2">分类占比</div>
      <div className="h-6 bg-muted rounded-full overflow-hidden flex">
        {categories.map((cat) => {
          const pct = maxTokens > 0 ? (cat.tokens / maxTokens) * 100 : 0
          if (pct < 0.5) return null
          return (
            <div
              key={cat.name}
              className="h-full transition-all duration-500"
              style={{ width: `${pct}%`, backgroundColor: cat.color }}
              title={`${cat.name}: ${formatTokenCount(cat.tokens)} tokens`}
            />
          )
        })}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// CategoryList
// ---------------------------------------------------------------------------

function CategoryList({
  categories,
  totalTokens,
}: {
  categories: ContextCategory[]
  totalTokens: number
}) {
  return (
    <div>
      <div className="text-sm font-medium text-foreground mb-3">分类详情</div>
      <div className="space-y-3">
        {categories.map((cat) => {
          const catPct = totalTokens > 0 ? (cat.tokens / totalTokens) * 100 : 0
          return (
            <div key={cat.name} className="flex items-center gap-3">
              <div className="w-3 h-3 rounded-sm shrink-0" style={{ backgroundColor: cat.color }} />
              <div className="flex-1 min-w-0">
                <div className="flex items-baseline justify-between">
                  <span className="text-sm text-foreground truncate">{cat.name}</span>
                  <span className="text-xs text-muted-foreground ml-2 shrink-0">
                    {formatTokenCount(cat.tokens)} tokens
                  </span>
                </div>
                <div className="mt-1 h-1.5 bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{ width: `${catPct}%`, backgroundColor: cat.color }}
                  />
                </div>
              </div>
              <span className="text-xs text-muted-foreground shrink-0 w-12 text-right">
                {catPct.toFixed(1)}%
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  }
  return String(n)
}
