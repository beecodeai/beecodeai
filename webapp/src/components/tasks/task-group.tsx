/**
 * TaskGroup — 可折叠卡片式分组
 *
 * 视觉：
 * - 白色圆角卡片容器
 * - 分组标题在卡片顶部，右侧 count + 折叠箭头
 * - task 与 task 之间用淡色顶边框分隔
 * - 标题与第一条 task 之间无分隔线
 * - count 为 0 的分组仍显示标题行；count 未提供时不显示数字
 */

import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
import { TaskCard } from '@/components/tasks/task-card'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { TaskCardTimeBasis } from '@/lib/task-state.js'

interface TaskGroupProps {
  title: string
  /** 未提供时不显示数字（用于「已关闭」懒加载前，避免显示误导性的 0）。 */
  count?: number
  tasks: TaskConfig[]
  /** 本分组的时间口径：按什么排的序，卡片就显示什么时间。 */
  timeBasis: TaskCardTimeBasis
  defaultOpen: boolean
  isUnread: (task: TaskConfig) => boolean
  isMentioned?: (task: TaskConfig) => boolean
  onClickTask: (task: TaskConfig) => void
  onTrigger?: (taskId: number) => void
  triggeringTaskId?: number | null
  activeTaskId?: number
  hasMore?: boolean
  onLoadMore?: () => void
  /** 展开时触发（用于「已关闭」首次展开懒加载）。 */
  onOpen?: () => void
  /** 分组内容加载中（首次展开或翻页）。 */
  loading?: boolean
  /** 分组内容加载失败；已有条目时也必须在底部可见，不能静默隐藏。 */
  error?: string | null
  onRetry?: () => void
}

export function TaskGroup({
  title,
  count,
  tasks,
  timeBasis,
  defaultOpen,
  isUnread,
  isMentioned,
  onClickTask,
  onTrigger,
  triggeringTaskId,
  activeTaskId,
  hasMore,
  onLoadMore,
  onOpen,
  loading,
  error,
  onRetry,
}: TaskGroupProps) {
  const [open, setOpen] = useState(defaultOpen)
  const Icon = open ? ChevronDown : ChevronRight

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next) onOpen?.()
  }

  return (
    <div className="mx-3 mb-3 rounded-2xl bg-white overflow-hidden">
      <div
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggle()
          }
        }}
        className="flex items-center justify-between w-full px-4 py-3 active:bg-slate-50 transition-colors duration-100 cursor-pointer"
      >
        <span className="text-[15px] font-semibold text-slate-900">{title}</span>
        <div className="flex items-center gap-1.5 text-slate-400">
          {count !== undefined && <span className="text-[14px] font-medium">{count}</span>}
          <Icon size={16} />
        </div>
      </div>

      {open && (
        <div>
          {tasks.map((task, index) => (
            <div key={task.id} className={index !== 0 ? 'border-t border-slate-100' : undefined}>
              {task.isRecurring && onTrigger ? (
                <RecurringTaskCard
                  task={task}
                  isUnread={isUnread(task)}
                  isMentioned={isMentioned ? isMentioned(task) : false}
                  isActive={task.id === activeTaskId}
                  onTrigger={onTrigger}
                  onClickTask={onClickTask}
                  triggering={triggeringTaskId === task.id}
                  timeBasis={timeBasis}
                />
              ) : (
                <TaskCard
                  task={task}
                  isUnread={isUnread(task)}
                  isMentioned={isMentioned ? isMentioned(task) : false}
                  isActive={task.id === activeTaskId}
                  timeBasis={timeBasis}
                  onClick={() => onClickTask(task)}
                />
              )}
            </div>
          ))}
          {error ? (
            <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-4 py-3">
              <span className="text-sm text-destructive">加载失败：{error}</span>
              {onRetry && (
                <button
                  type="button"
                  className="shrink-0 text-sm font-medium text-primary active:opacity-70"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRetry()
                  }}
                >
                  重试
                </button>
              )}
            </div>
          ) : loading ? (
            <div className="border-t border-slate-100 px-4 py-3 text-sm text-slate-400">
              加载中…
            </div>
          ) : hasMore && onLoadMore ? (
            <button
              type="button"
              className="w-full border-t border-slate-100 px-4 py-3 text-sm font-medium text-primary active:bg-slate-50"
              onClick={(event) => {
                event.stopPropagation()
                onLoadMore()
              }}
            >
              加载更多
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}
