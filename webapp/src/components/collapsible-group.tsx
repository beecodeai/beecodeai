/**
 * CollapsibleGroup — 列表页的分组折叠（代码库列表 / 凭证列表共用）。
 *
 * 标题行整行可点：分组名 + 条目数 + 展开箭头，展开后渲染本组条目（行容器与分隔线由页面决定）。
 * 搜索中由调用方传 forceExpanded：强制展开、标题行不再可点，命中结果不会被折叠藏住。
 * 展开状态只在本次停留内有效（不持久化），离开页面后回到 defaultOpen。
 */

import { ChevronDown, ChevronRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'

interface CollapsibleGroupProps {
  /** 分组名（团队名 / 「我的（个人）」/「临时凭证」）。 */
  title: string
  /** 本组条目数；折叠时也显示。 */
  count: number
  /** 进入页面时的展开状态。 */
  defaultOpen: boolean
  /** 搜索中：强制展开，标题行不再可点。 */
  forceExpanded?: boolean
  children: ReactNode
}

export function CollapsibleGroup({
  title,
  count,
  defaultOpen,
  forceExpanded = false,
  children,
}: CollapsibleGroupProps) {
  const [open, setOpen] = useState(defaultOpen)
  const expanded = forceExpanded || open

  const header = (
    <>
      <span className="min-w-0 flex-1 text-scroll text-[12px] font-semibold text-muted-foreground">
        {title}
      </span>
      <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{count}</span>
      {forceExpanded ? (
        // 搜索时标题行不可点，留出箭头的位置让数量与可折叠时对齐。
        <span aria-hidden className="w-3.5 shrink-0" />
      ) : expanded ? (
        <ChevronDown size={14} aria-hidden className="shrink-0 text-muted-foreground" />
      ) : (
        <ChevronRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
      )}
    </>
  )

  return (
    <section>
      {forceExpanded ? (
        <div className="flex min-h-11 items-center gap-1.5 px-4">{header}</div>
      ) : (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-11 w-full items-center gap-1.5 px-4 text-left transition-colors active:bg-muted/50"
        >
          {header}
        </button>
      )}
      {/* 行列表的容器和分隔线由页面提供，组件只管折叠，避免顺手改掉某一页的行样式。 */}
      {expanded && children}
    </section>
  )
}
