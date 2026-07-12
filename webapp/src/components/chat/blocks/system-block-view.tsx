/**
 * SystemBlockView — V4
 *
 * 兜底系统消息，使用 CollapsibleCard 保持与其他 block 一致的交互体验。
 *
 * info:    默认折叠，Info 图标
 * warning: 默认展开，AlertTriangle 图标
 * error:   默认展开，XCircle 图标 + 红色边框背景
 */
import { AlertTriangle, Info, XCircle } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { SystemBlock } from '@/types/chat'
import { CollapsibleCard } from '../collapsible-card'

const VARIANT_CONFIG: Record<string, { icon: typeof Info; iconColor: string; isError?: boolean }> =
  {
    info: { icon: Info, iconColor: 'text-muted-foreground' },
    warning: { icon: AlertTriangle, iconColor: 'text-amber-500' },
    error: { icon: XCircle, iconColor: 'text-destructive', isError: true },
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
  const config = VARIANT_CONFIG[block.variant] || VARIANT_CONFIG.info
  const Icon = config.icon
  const hasDetail = !!block.detail

  // error / warning 默认展开
  const autoExpand = block.variant === 'error' || block.variant === 'warning'
  const didAutoExpand = useRef(false)
  useEffect(() => {
    if (!didAutoExpand.current && autoExpand && !expanded) {
      didAutoExpand.current = true
      onToggle()
    }
  }, [autoExpand, expanded, onToggle])

  // 无 detail → 不可折叠的纯信息卡片，不显示 chevron
  if (!hasDetail) {
    return (
      <div className="rounded-xl bg-white px-3 py-2 text-xs flex items-center gap-2">
        <Icon size={14} className={`${config.iconColor} shrink-0`} />
        <span className="truncate text-foreground">{block.headline}</span>
      </div>
    )
  }

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={onToggle}
      icon={<Icon size={14} className={`${config.iconColor} shrink-0`} />}
      title={block.headline}
      isError={config.isError}
    >
      <pre className="max-h-64 overflow-auto text-[11px] whitespace-pre-wrap break-all font-mono text-muted-foreground">
        {block.detail}
      </pre>
    </CollapsibleCard>
  )
}
