import { formatTaskReference } from '@/lib/display-labels'
import type { TaskSearchItem } from '@/lib/schemas/search-api'
import { formatTime } from '@/utils/time-format'
import { TaskStatusIcon } from './task-status-icon'

export function SearchResultCard({ item, onClick }: { item: TaskSearchItem; onClick: () => void }) {
  let partOffset = 0
  return (
    <button
      type="button"
      onClick={onClick}
      className="block w-full px-4 py-3 text-left transition-colors active:bg-slate-50"
      aria-label={`打开任务 ${item.task.title}`}
    >
      <div className="text-scroll text-[16px] font-semibold leading-6 text-slate-900">
        {item.task.title}
      </div>
      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] leading-5 text-slate-400">
        <TaskStatusIcon status={item.task.status} />
        <span className="min-w-0 truncate">
          {formatTaskReference(item.task.id, item.task.repoName)}
        </span>
        <time className="ml-auto shrink-0 tabular-nums">{formatTime(item.task.updatedAt)}</time>
      </div>
      {/* 只在正文命中时显示摘要行：纯标题命中的 parts 为空，再显示就会与上面的标题重复。 */}
      {item.match.parts.length > 0 && (
        <p className="mt-0.5 truncate text-[13px] leading-5 text-slate-500">
          {item.match.parts.map((part) => {
            const key = `${partOffset}-${part.highlighted}`
            partOffset += part.text.length
            return part.highlighted ? (
              <mark key={key} className="rounded-sm bg-amber-200 px-px text-inherit">
                {part.text}
              </mark>
            ) : (
              <span key={key}>{part.text}</span>
            )
          })}
        </p>
      )}
    </button>
  )
}
