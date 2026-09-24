/**
 * TaskGroup — 可折叠卡片式分组
 *
 * 视觉：
 * - 白色圆角卡片容器
 * - 分组标题在卡片顶部，右侧 count + 折叠箭头
 * - task 与 task 之间用淡色顶边框分隔
 * - 标题与第一条 task 之间无分隔线
 * - count 为 0 的分组仍显示标题行
 */

import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
import { TaskCard } from '@/components/tasks/task-card'
import type { TaskConfig } from '@/lib/schemas/task-events.js'

interface TaskGroupProps {
  title: string
  count: number
  tasks: TaskConfig[]
  defaultOpen: boolean
  isUnread: (task: TaskConfig) => boolean
  isMentioned?: (task: TaskConfig) => boolean
  onClickTask: (task: TaskConfig) => void
  onTrigger?: (taskId: number) => void
  triggeringTaskId?: number | null
  activeTaskId?: number
  hasMore?: boolean
  onLoadMore?: () => void
}

export function TaskGroup({
  title,
  count,
  tasks,
  defaultOpen,
  isUnread,
  isMentioned,
  onClickTask,
  onTrigger,
  triggeringTaskId,
  activeTaskId,
  hasMore,
  onLoadMore,
}: TaskGroupProps) {
  const [open, setOpen] = useState(defaultOpen)
  const Icon = open ? ChevronDown : ChevronRight

  return (
    <div className="mx-3 mb-3 rounded-2xl bg-white overflow-hidden">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setOpen(!open)
          }
        }}
        className="flex items-center justify-between w-full px-4 py-3 active:bg-slate-50 transition-colors duration-100 cursor-pointer"
      >
        <span className="text-[15px] font-semibold text-slate-900">{title}</span>
        <div className="flex items-center gap-1.5 text-slate-400">
          <span className="text-[14px] font-medium">{count}</span>
          <Icon size={16} />
        </div>
      </div>

      {open && tasks.length > 0 && (
        <div>
          {tasks.map((task, index) => (
            <div key={task.id} className={index !== 0 ? 'border-t border-slate-100' : undefined}>
              {task.isRecurring && onTrigger ? (
                <RecurringTaskCard
                  task={task}
                  isUnread={isUnread(task)}
                  isActive={task.id === activeTaskId}
                  onTrigger={onTrigger}
                  onClickTask={onClickTask}
                  triggering={triggeringTaskId === task.id}
                />
              ) : (
                <TaskCard
                  task={task}
                  isUnread={isUnread(task)}
                  isMentioned={isMentioned ? isMentioned(task) : false}
                  isActive={task.id === activeTaskId}
                  onClick={() => onClickTask(task)}
                />
              )}
            </div>
          ))}
          {hasMore && onLoadMore && (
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
          )}
        </div>
      )}
    </div>
  )
}
