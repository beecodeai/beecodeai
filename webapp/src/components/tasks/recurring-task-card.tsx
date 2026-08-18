/**
 * RecurringTaskCard — 重复任务卡片（v2 redesign）
 *
 * 设计要点：
 *   - Grid 布局：3 行 × 2 列
 *     row 1: 状态点 + 标题（flex-1，截断省略） + 触发规则胶囊
 *     row 2: RepoName#TaskID · Agent 徽章（执行中）
 *     row 3: Comment 预览
 *     row 2-3 右列: 执行按钮（垂直居中，仅待执行）
 *   - 触发规则胶囊：浅色填充 + 主色文字 + 类型图标（按 daily/weekly/monthly/manual 配色）
 *   - Soft 风格执行按钮：浅蓝填充 + 主色文字 + 闪电图标
 *   - 待执行（无 Agent）显示按钮；执行中（有 Agent）右侧留空，Agent 徽章在 row 2
 */

import { Calendar, CalendarDays, Clock, Hand, Loader2, Settings2, Timer, Zap } from 'lucide-react'
import { useMemo } from 'react'
import { AgentStateBadge } from '@/components/agent-state-badge'
import { formatTaskReference } from '@/lib/display-labels'
import { classifyRrule, describeRrule, type RecurrenceKind } from '@/lib/rrule-utils'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { getKnownComputerReachability } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import {
  deriveSessionPresentation,
  getLatestSessionProjection,
} from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'
import { RUNNING_COLOR, UNREAD_COLOR } from '@/utils/agent-state'

interface RecurringTaskCardProps {
  task: TaskConfig
  isUnread: boolean
  commentPreview: string | null
  onTrigger: (taskId: number) => void
  onClickTask: (task: TaskConfig) => void
  /** 触发中（API 调用中） */
  triggering?: boolean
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

function getTaskDotColor(
  status: TaskConfig['status'],
  isUnread: boolean,
  hasRunningAgent: boolean,
): string {
  if (status === 'closed') return '#c7c7cc'
  if (isUnread) return UNREAD_COLOR
  if (hasRunningAgent) return RUNNING_COLOR
  return '#8e8e93'
}

export function RecurringTaskCard({
  task,
  isUnread,
  commentPreview,
  onTrigger,
  onClickTask,
  triggering = false,
}: RecurringTaskCardProps) {
  const triggerLabel = describeRrule(task.recurrenceRule, task.dtstart)
  const kind = classifyRrule(task.recurrenceRule, task.dtstart)
  const ruleMeta = RULE_PILL_META[kind]
  const RuleIcon = ruleMeta.Icon

  // 只订阅当前 task 的 sessions，避免全局 sessions 变化导致所有卡片重渲染
  const taskSessions = useSessionStore((s) => s.sessions[task.id])
  const computers = useComputerStore((state) => state.computers)
  const agents = useAgentStore((state) => state.agents)
  const repos = useRepoStore((state) => state.repos)
  const agentStates = useMemo(
    () =>
      task.agentIds.map((agentId) => {
        const session = getLatestSessionProjection(taskSessions ?? [], agentId)
        const presentation = session
          ? deriveSessionPresentation({
              desiredState: session.desiredState,
              lastStatus: session.lastStatus,
              lastStatusAt: session.lastStatusAt,
              reachability: getKnownComputerReachability(
                session.computerId,
                computers,
                session.desiredReason,
              ),
            })
          : null
        return {
          id: agentId,
          name: agents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
          presentation,
        }
      }),
    [agents, computers, taskSessions, task.agentIds],
  )
  const hasRunningAgent = agentStates.some((agent) => agent.presentation?.isObservedActive)
  const dotColor = getTaskDotColor(task.status, isUnread, hasRunningAgent)
  const isRunning = task.agentIds.length > 0
  const showRunButton = !isRunning && !triggering

  return (
    <div
      className="grid items-center"
      style={{
        gridTemplateColumns: '1fr auto',
        gridTemplateRows: 'auto auto auto',
      }}
    >
      {/* 行 1：状态点 + 标题 + 触发规则胶囊（全宽） */}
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
        className="col-span-full row-start-1 flex items-center gap-2 px-4 pt-3 pb-0 text-left active:bg-slate-50 transition-colors duration-100 min-w-0 cursor-pointer"
      >
        <span
          className="w-2 h-2 rounded-full shrink-0 mt-[2px]"
          style={{ backgroundColor: dotColor }}
        />
        <span
          className={cn(
            'text-[16px] leading-snug truncate flex-1 min-w-0',
            isUnread ? 'font-semibold text-slate-900' : 'font-medium text-slate-900',
          )}
        >
          {task.title}
        </span>
        <span
          className={cn(
            'inline-flex items-center gap-[3px] shrink-0',
            'text-[12px] font-medium leading-none whitespace-nowrap',
            ruleMeta.className,
          )}
        >
          <RuleIcon size={12} strokeWidth={2.25} />
          {triggerLabel}
        </span>
      </div>

      {/* 行 2：RepoName#TaskID + Agent 徽章（只占左列） */}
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
        className="col-start-1 row-start-2 flex items-center gap-1.5 pl-4 pr-2 pt-1 text-left active:bg-slate-50 transition-colors duration-100 min-w-0 cursor-pointer"
      >
        <span className="text-[12px] text-slate-400 shrink-0 font-medium tabular-nums">
          {formatTaskReference(task.id, repos.find((repo) => repo.id === task.repoId)?.name)}
        </span>
        {agentStates.length > 0 && (
          <>
            <span className="text-slate-300 shrink-0">·</span>
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              {agentStates.map(({ id, name, presentation }) => (
                <AgentStateBadge
                  key={id}
                  state={presentation?.badgeState ?? 'not-running'}
                  name={name}
                  label={presentation?.badgeLabel ?? '无 Session'}
                  reachability={presentation?.reachability}
                />
              ))}
            </span>
          </>
        )}
      </div>

      {/* 行 3：Comment 预览（只占左列） */}
      {commentPreview && (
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
          className="col-start-1 row-start-3 pl-4 pr-2 pb-3 text-left active:bg-slate-50 transition-colors duration-100 min-w-0 cursor-pointer"
        >
          <p className="text-[13px] text-slate-400 font-normal truncate">{commentPreview}</p>
        </div>
      )}
      {!commentPreview && <div className="col-start-1 row-start-3 pb-3" />}

      {/* 右列：执行按钮（跨行 2-3，垂直居中） */}
      {showRunButton && (
        <div className="col-start-2 row-start-2 row-span-2 flex items-center justify-end pr-4 pl-1">
          <button
            type="button"
            onClick={() => onTrigger(task.id)}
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
        </div>
      )}
      {triggering && (
        <div className="col-start-2 row-start-2 row-span-2 flex items-center justify-end pr-4 pl-1">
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
        </div>
      )}
    </div>
  )
}
