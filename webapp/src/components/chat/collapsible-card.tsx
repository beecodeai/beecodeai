/**
 * CollapsibleCard — 可折叠卡片公共组件
 *
 * 提取自 chat-bubble.tsx 中 7 处重复的折叠/展开模式。
 * 包含：可点击头部（键盘可访问）、图标、标题/预览、折叠/展开指示器、内容区域。
 */
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { useTimelineEventMeta } from './timeline-event-row'

interface CollapsibleCardProps {
  /** 是否展开 */
  expanded: boolean
  /** 切换展开/折叠 */
  onToggle: () => void
  /** 头部左侧图标 */
  icon: ReactNode
  /** 头部标题/预览文本（折叠态显示） */
  title: ReactNode
  /** 展开态的标题（可选，默认显示 title） */
  expandedTitle?: ReactNode
  /** 头部右侧额外内容（如状态标签、图片预览） */
  badge?: ReactNode
  /** 展开后的内容 */
  children?: ReactNode
  /** 卡片容器额外 class */
  className?: string
  /** 头部额外 class */
  headerClassName?: string
  /** 是否为错误状态 */
  isError?: boolean
  /** 展开内容区是否显示顶部分隔线 */
  showDivider?: boolean
}

export function CollapsibleCard({
  expanded,
  onToggle,
  icon,
  title,
  expandedTitle,
  badge,
  children,
  className,
  headerClassName,
  isError,
  showDivider,
}: CollapsibleCardProps) {
  const eventMeta = useTimelineEventMeta()

  return (
    <div
      className={cn(
        'rounded-xl overflow-hidden',
        isError ? 'border border-destructive/40 bg-destructive/10' : 'bg-white',
        className,
      )}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className={cn(
          'w-full flex items-center gap-2 px-3 py-2 text-xs transition-colors cursor-pointer',
          isError ? 'hover:bg-destructive/10' : 'hover:bg-muted/60',
          headerClassName,
        )}
      >
        {eventMeta && (
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
            {eventMeta.time}
          </span>
        )}
        {icon}
        <span
          data-testid="event-title"
          className="min-w-0 flex-1 truncate text-left text-foreground"
        >
          {expanded && expandedTitle ? expandedTitle : title}
        </span>
        {(badge || eventMeta?.tokenLabel) && (
          <span
            data-testid="event-metadata"
            className="flex shrink-0 items-center gap-1.5 text-muted-foreground"
          >
            {badge}
            {eventMeta?.tokenLabel && (
              <span className="font-mono text-[10px] tabular-nums">{eventMeta.tokenLabel}</span>
            )}
          </span>
        )}
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        )}
      </div>
      {expanded && children && (
        <div
          className={cn(
            'px-3.5 pb-3 space-y-2 text-xs',
            showDivider && 'border-t border-border/30',
          )}
        >
          {children}
        </div>
      )}
    </div>
  )
}
