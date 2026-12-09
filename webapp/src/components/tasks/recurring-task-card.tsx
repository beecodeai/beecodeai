/**
 * RecurringTaskCard — 重复任务卡片
 *
 * 设计要点：
 *   - Grid 布局：最多 3 行
 *     row 1: 状态点 + 标题（flex-1，截断省略） + 触发规则胶囊
 *     row 2: RepoName#TaskID + 更新时间 + Workflow/特权/自动跟进
 *     row 3: 当前 Agent；待触发时显示状态 + 执行/触发中按钮
 *   - 触发规则胶囊：浅色填充 + 主色文字 + 类型图标（按 daily/weekly/monthly/manual 配色）
 *   - Soft 风格执行按钮：浅蓝填充 + 主色文字 + 闪电图标
 *   - 待触发（无 Agent）显示按钮；执行中（有 Agent）隐藏按钮，Agent 在 row 3
 */

import {
  AtSign,
  Calendar,
  CalendarDays,
  Circle,
  Clock,
  Hand,
  Loader2,
  Settings2,
  Timer,
  Zap,
} from 'lucide-react'
import { TaskAgentSessionBadges } from '@/components/tasks/task-agent-session-badges'
import { TaskCardWorkflowStatus } from '@/components/tasks/task-card-workflow-status'
import { useTaskAgentPresentations } from '@/components/tasks/use-task-agent-presentations'
import { taskRepoLabel } from '@/lib/display-labels.js'
import {
  classifyRrule,
  describeRrule,
  type RecurrenceKind,
  timeZoneSuffix,
} from '@/lib/rrule-utils'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { type TaskCardTimeBasis, taskCardTime } from '@/lib/task-state.js'
import { deviceTimeZone } from '@/lib/timezone'
import { cn } from '@/lib/utils'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { UNREAD_COLOR } from '@/utils/task-status-colors'
import { formatTime } from '@/utils/time-format'

interface RecurringTaskCardProps {
  task: TaskConfig
  isUnread: boolean
  /** 未读区间里有直接 @ 我（未读 @ 优先于未读点显示，和普通任务卡片同一口径） */
  isMentioned?: boolean
  onTrigger: (taskId: number) => void
  onClickTask: (task: TaskConfig) => void
  /** 当前选中 */
  isActive?: boolean
  /** 触发中（API 调用中） */
  triggering?: boolean
  /** 时间显示口径：本分组按什么排的序，就显示什么时间。 */
  timeBasis: TaskCardTimeBasis
}

const RULE_PILL_META: Record<
  RecurrenceKind,
  {
    className: string
    Icon: typeof Clock
  }
> = {
  minutely: {
    className: 'text-cyan-600',
    Icon: Timer,
  },
  hourly: {
    className: 'text-amber-600',
    Icon: Timer,
  },
  daily: {
    className: 'text-orange-600',
    Icon: Clock,
  },
  weekdays: {
    className: 'text-blue-600',
    Icon: Calendar,
  },
  weekly: {
    className: 'text-violet-600',
    Icon: Calendar,
  },
  monthly: {
    className: 'text-emerald-600',
    Icon: CalendarDays,
  },
  yearly: {
    className: 'text-teal-600',
    Icon: CalendarDays,
  },
  manual: {
    className: 'text-pink-600',
    Icon: Hand,
  },
  custom: {
    className: 'text-slate-500',
    Icon: Settings2,
  },
}

export function RecurringTaskCard({
  task,
  isUnread,
  isMentioned = false,
  onTrigger,
  onClickTask,
  isActive = false,
  triggering = false,
  timeBasis,
}: RecurringTaskCardProps) {
  const taskTimeZone = task.timezone || deviceTimeZone()
  // 手动触发的重复任务没有规则，不标时区。
  const triggerLabel =
    task.recurrenceRule === null
      ? '手动触发'
      : `${describeRrule(task.recurrenceRule, task.dtstart, 'short', taskTimeZone)}${timeZoneSuffix(taskTimeZone)}`
  const kind = classifyRrule(task.recurrenceRule, task.dtstart)
  const ruleMeta = RULE_PILL_META[kind]
  const RuleIcon = ruleMeta.Icon

  const lastReadEventId = useTaskStore((state) => state.lastReadEventId[task.id] ?? 0)
  const lastReadEventAt = useTaskStore((state) => state.lastReadEventAt[task.id])
  const repoName = useRepoStore((state) =>
    task.repoId === null ? undefined : state.getRepo(task.repoId),
  )?.name
  const repoLabel = taskRepoLabel(task, repoName)
  const { agents: agentStates } = useTaskAgentPresentations(task)
  const hasAgentSession = agentStates.some((agent) => agent.presentation !== null)
  // 已关闭任务的会话只剩终态，卡片不展示 Agent 状态（与普通任务卡片同一规则），行 3 改为显示「已关闭」。
  const isRunning = task.status === 'open' && task.agentIds.length > 0
  // 系列为空（执行者被删）：不会再自动触发，也不该给「执行」按钮；点卡片进详情重新选择。
  const isPaused = task.isRecurring && !isRunning && task.recurringAgentIds.length === 0
  const showRunButton = task.status === 'open' && !isRunning && !isPaused && !triggering
  const showTriggering = task.status === 'open' && !isRunning && triggering
  const timeDisplay = formatTime(
    taskCardTime(task, timeBasis, { watermark: lastReadEventId, readAt: lastReadEventAt }),
  )

  return (
    <div
      data-active={isActive || undefined}
      className={cn('relative grid grid-cols-1 items-center', isActive && 'bg-primary/5')}
    >
      {isActive && (
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-primary" />
      )}
      {/* 行 1：标题 + 未读点 + 触发规则胶囊（全宽） */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => onClickTask(task)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onClickTask(task)
          }
        }}
        className="row-start-1 flex items-center gap-2 px-4 pt-3 pb-0 text-left active:bg-slate-50 transition-colors duration-100 min-w-0 cursor-pointer"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            className={cn(
              'min-w-0 text-scroll text-[16px] leading-snug',
              isUnread ? 'font-semibold text-slate-900' : 'font-medium text-slate-900',
            )}
          >
            {task.title}
          </span>
          {isMentioned ? (
            <AtSign
              size={14}
              aria-hidden="true"
              data-testid="task-mention-mark"
              className="relative -top-0.5 shrink-0"
              style={{ color: UNREAD_COLOR }}
            />
          ) : isUnread ? (
            <span
              aria-hidden="true"
              data-testid="task-unread-dot"
              className="block h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: UNREAD_COLOR }}
            />
          ) : null}
        </span>
        <span
          className={cn(
            // 规则 + 时区在窄列里放不下：允许收缩并在自身区域内横向滚动，不折行、不截断、不溢出卡片（425/426 口径）。
            'inline-flex min-w-0 max-w-[60%] items-center gap-[3px] overflow-x-auto',
            'text-[12px] font-medium leading-none whitespace-nowrap text-scroll',
            ruleMeta.className,
          )}
        >
          <RuleIcon size={12} strokeWidth={2.25} />
          {triggerLabel}
        </span>
      </div>

      {/* 行 2：RepoName#TaskID + 时间 + Workflow/特权/自动跟进状态 */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => onClickTask(task)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onClickTask(task)
          }
        }}
        className={cn(
          'task-card-metadata-row row-start-2 flex min-w-0 items-center gap-2 px-4 pt-1',
          'text-left text-[12px] text-slate-400 active:bg-slate-50 transition-colors duration-100 cursor-pointer',
          isRunning && !hasAgentSession && 'pb-3',
        )}
      >
        <span className="flex min-w-0 flex-1 items-center font-medium tabular-nums">
          <span className="truncate">{repoLabel}</span>
          <span className="shrink-0">#{task.id}</span>
        </span>
        <TaskCardWorkflowStatus task={task} timeDisplay={timeDisplay} />
      </div>

      {/* 行 3：执行中显示当前 Agent；待触发显示状态与执行控件 */}
      {(!isRunning || hasAgentSession) && (
        <div
          role="button"
          tabIndex={0}
          onClick={() => onClickTask(task)}
          onKeyDown={(e) => {
            if (e.target instanceof HTMLElement && e.target.closest('button')) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onClickTask(task)
            }
          }}
          className={cn(
            'row-start-3 flex min-h-[30px] min-w-0 items-center gap-2 px-4 pb-3',
            'text-left text-[12px] text-slate-400 active:bg-slate-50',
            'transition-colors duration-100 cursor-pointer',
            isRunning ? 'task-card-agent-row' : 'task-card-trigger-row',
          )}
        >
          {isRunning ? (
            <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              <TaskAgentSessionBadges agents={agentStates} />
            </span>
          ) : (
            <>
              <span className="inline-flex min-w-0 flex-1 items-center gap-1 text-slate-400">
                <Circle size={11} strokeWidth={2} aria-hidden="true" />
                {task.status === 'closed' ? '已关闭' : isPaused ? '已暂停' : '待触发'}
              </span>
              {showRunButton && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation()
                    onTrigger(task.id)
                  }}
                  disabled={triggering}
                  className={cn(
                    'inline-flex items-center gap-1 px-3.5 py-1.5 pl-2.5 rounded-full',
                    'text-[13px] font-semibold leading-none tracking-tight whitespace-nowrap',
                    'bg-blue-50 text-[var(--primary,#1976d2)]',
                    'hover:bg-blue-100 active:bg-blue-100 active:scale-95',
                    'transition-all duration-100 border border-transparent',
                  )}
                >
                  <Zap size={13} strokeWidth={2.5} fill="currentColor" />
                  执行
                </button>
              )}
              {showTriggering && (
                <span
                  className={cn(
                    'inline-flex items-center gap-1 px-3.5 py-1.5 pl-2.5 rounded-full',
                    'text-[13px] font-semibold leading-none tracking-tight whitespace-nowrap',
                    'bg-slate-100 text-slate-400',
                  )}
                >
                  <Loader2 size={13} className="animate-spin" />
                  触发中
                </span>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
