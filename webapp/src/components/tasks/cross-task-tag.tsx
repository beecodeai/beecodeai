/**
 * CrossTaskTag — 跨任务来源标签（`代码库#编号`）。
 *
 * 同一份判定、文案与跳转只在这里维护：完整卡片（CommentCard）和两行过程记录
 * （ProcessEventRow）都要显示它，两处各写一份会漂移。
 *
 * 只认 Agent 作者：跨任务的用户 / 系统事件不标来源。
 * 空间不够时截断代码库名保住 #编号——编号才是"哪个任务"，代码库名只是消歧。
 *
 * 两种形态按「能不能点」分开，不要长得一样：
 * - 完整卡片：可点的蓝色胶囊按钮（跳来源任务）；
 * - 折叠行：只展示，用产品既有的任务引用文字样式（灰字 `代码库#编号`，同任务列表），
 *   点它只是展开整行。用户对折叠行的预期是「先展开看全文」，这里不该出现按钮感。
 */
import { useNavigate } from 'react-router'
import { taskRepoLabel } from '@/lib/display-labels'
import type { TaskEvent } from '@/lib/schemas/task-events'
import { cn } from '@/lib/utils'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'

/** 事件作者的来源任务：跨任务 Agent 事件才返回 id，其余返回 null。 */
export function crossTaskSourceTaskId(
  event: Pick<TaskEvent, 'type' | 'authorType'> & { authorTaskId?: number | null },
  currentTaskId?: number,
): number | null {
  // 只有「以 Agent 身份发言」的两类事件标来源；task_triggered 等按系统展示，
  // 标来源会把刻意隐藏的作者又暴露出来。
  if (event.type !== 'comment' && event.type !== 'workflow_action') return null
  if (event.authorType !== 'agent') return null
  const sourceTaskId = event.authorTaskId
  if (!sourceTaskId || !currentTaskId || sourceTaskId === currentTaskId) return null
  return sourceTaskId
}

interface CrossTaskTagProps {
  sourceTaskId: number | null
  /** 折叠行传 false：只展示来源，点整行先展开；完整卡片里才可点跳转。 */
  interactive?: boolean
  className?: string
}

export function CrossTaskTag({ sourceTaskId, interactive = true, className }: CrossTaskTagProps) {
  const navigate = useNavigate()
  const tasks = useTaskStore((state) => state.taskById)
  const repos = useRepoStore((state) => state.repos)
  if (sourceTaskId === null) return null
  const sourceTask = tasks[sourceTaskId]
  const repoName =
    sourceTask && sourceTask.repoId !== null
      ? repos.find((repo) => repo.id === sourceTask.repoId)?.name
      : null
  const repoLabel = sourceTask ? taskRepoLabel(sourceTask, repoName) : '未知代码库'
  const label = `${repoLabel}#${sourceTaskId}`
  const children = (
    <>
      <span className="min-w-0 truncate">{repoLabel}</span>
      <span className="shrink-0">#{sourceTaskId}</span>
    </>
  )
  if (!interactive) {
    // 只展示：用任务列表同款的任务引用文字（灰字、无底色、无 hover），不做按钮感。
    return (
      <span
        className={cn(
          'flex min-w-0 max-w-[9rem] shrink-0 items-center text-[12px] leading-none text-slate-400 lg:max-w-[16rem]',
          className,
        )}
        title={label}
      >
        {children}
      </span>
    )
  }
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation()
        navigate(`/home/tasks/${sourceTaskId}`)
      }}
      aria-label={label}
      title={label}
      className={cn(
        'flex shrink-0 items-center rounded-full bg-blue-50 px-1.5 py-0.5 text-[12px] font-medium text-blue-500 transition-colors',
        'hover:text-blue-600 active:text-blue-700',
        className,
      )}
    >
      {children}
    </button>
  )
}
