/**
 * SystemBlockView — V4
 *
 * info:  紧凑单行, 默认折叠, 可展开查看 JSON detail
 * error: 红色底色, 默认展开
 * warning: 黄色底色, 默认展开
 */

import type { SystemBlock } from '@/types/chat'

const VARIANT_STYLES: Record<string, string> = {
  info: 'bg-muted/30 text-muted-foreground',
  error: 'bg-destructive/10 text-destructive',
  warning: 'bg-amber-50 text-amber-800',
}

export function SystemBlockView({
  block,
  expanded,
  onToggle,
}: {
  block: SystemBlock
  expanded: boolean
  onToggle: () => void
}) {
  const style = VARIANT_STYLES[block.variant] || VARIANT_STYLES.info
  const hasDetail = !!block.detail

  return (
    <div className={`w-full rounded px-3 py-1.5 text-xs ${style}`}>
      <button
        type="button"
        onClick={hasDetail ? onToggle : undefined}
        className="w-full text-left flex items-center gap-1"
      >
        <span>{block.variant === 'error' ? '⚠️' : block.variant === 'warning' ? '⚡' : 'ℹ️'}</span>
        <span className="truncate flex-1">{block.headline}</span>
        {hasDetail && <span className="shrink-0">{expanded ? '▾' : '▸'}</span>}
      </button>
      {hasDetail && expanded && (
        <pre className="mt-1.5 max-h-64 overflow-auto text-[11px] whitespace-pre-wrap break-all">
          {block.detail}
        </pre>
      )}
    </div>
  )
}
