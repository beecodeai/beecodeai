/**
 * ProcessEventRow — 过程消息的两行记录。
 *
 * 折叠态是导航层，不是正文的缩水版：整条消息两行高，
 * 第一行是元数据（作者、跨任务来源、时间、类型标签），第二行是正文。
 * 点开回到现有 CommentCard，收起沿用气泡内的「收起」行。
 */
import { ChevronRight, Puzzle } from 'lucide-react'
import { CrossTaskTag } from '@/components/tasks/cross-task-tag'
import { cn } from '@/lib/utils'
import { compactSummary, stripTagPrefix } from '@/utils/process-event-summary'
import { formatTime } from '@/utils/time-format'

/** 过程消息折叠后的内容高度（元数据 18 + 间距 2 + 正文 26 + 上下内边距 6/6 + 分隔线 1）。 */
export const PROCESS_ROW_HEIGHT = 58

interface ProcessEventRowProps {
  /** 作者名 / 事件类型（「系统」「验收执行者」）。 */
  header: string
  /** 类型标签（「审查通过」「自动跟进」）；没有类型标签时为 undefined。 */
  tag?: string
  createdAt: number
  content: string
  onExpand: () => void
  /** 程序令牌消息：作者名后带程序图标。 */
  isProgram?: boolean
  /** 跨任务 Agent 的来源任务 id：折叠态也要能区分这条消息来自哪个任务。 */
  sourceTaskId?: number | null
  /** 定位后短暂高亮：只作用于整行。 */
  focused?: boolean
}

export function ProcessEventRow({
  header,
  tag,
  createdAt,
  content,
  onExpand,
  isProgram = false,
  sourceTaskId = null,
  focused = false,
}: ProcessEventRowProps) {
  const summary = stripTagPrefix(compactSummary(content), tag)
  return (
    // 行根是 role=button 而不是 <button>：来源标签自己是按钮，按钮不能嵌按钮。
    <div
      role="button"
      tabIndex={0}
      onClick={onExpand}
      onKeyDown={(event) => {
        // 来源标签自己的 Enter / Space 只走它自己的跳转，不能再把行展开一次。
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onExpand()
        }
      }}
      aria-label={`展开 ${header} 的消息`}
      className={cn(
        'group relative block w-full cursor-pointer text-left transition-colors',
        'hover:bg-slate-100/60 active:bg-slate-100',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40',
        // 定位高亮沿用未审评论的 inset 黄边：不产生位移。
        focused
          ? 'shadow-[inset_0_0_0_1.5px_rgba(251,191,36,0.6)]'
          : 'shadow-[inset_0_0_0_1.5px_rgba(251,191,36,0)]',
        'py-1.5',
      )}
    >
      <span className="flex h-[18px] min-w-0 items-center leading-none">
        {/* 名称先截断：来源标签、时间、类型比名称更需要完整（名称点开就是全文）。 */}
        <span
          className="mr-1.5 min-w-0 truncate text-[12px] font-medium text-slate-500"
          title={header}
        >
          {header}
        </span>
        {isProgram && (
          <span className="mr-1.5 inline-flex h-3 w-3 -translate-y-px items-center justify-center align-middle">
            <Puzzle size={11} className="text-muted-foreground" aria-label="程序" />
          </span>
        )}
        <CrossTaskTag sourceTaskId={sourceTaskId} compact className="mr-1.5" />
        <span className="mr-1.5 shrink-0 text-[12px] text-slate-400">{formatTime(createdAt)}</span>
        {tag && (
          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] leading-none text-slate-500">
            {tag}
          </span>
        )}
      </span>
      <span className="mt-0.5 block truncate whitespace-nowrap overflow-hidden pr-12 text-[16px] leading-[26px] text-foreground">
        {summary}
      </span>
      <ChevronRight
        size={16}
        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 transition-colors group-hover:text-slate-600"
      />
      <span
        aria-hidden
        className="pointer-events-none absolute bottom-0 left-3 right-3 h-px bg-slate-100"
      />
    </div>
  )
}
