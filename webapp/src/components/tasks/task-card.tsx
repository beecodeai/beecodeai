/**
 * TaskCard — Task 列表中的单个卡片（Reminders 风格）
 *
 * 3 行布局：
 * 行1: Task 状态点 + 标题
 * 行2: repo#num · agents（按 Session 状态染色+图标+动画） · 时间
 * 行3: 最新 comment 预览（条件渲染）
 *
 * Task 状态点颜色规则（优先级从高到低）：
 * - 已关闭 → 浅灰
 * - 未读   → 蓝色（UNREAD_COLOR）
 * - 有 agent 在运行 → 绿色（RUNNING_COLOR）
 * - 其他   → 中性灰
 *
 * Agent 状态（与 SessionConfig['status'] 保持一致）：
 * preparing | opening | idle | turn-running | closing | ended | failed
 */
import { useMemo } from 'react'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { getLatestSessionProjection } from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'
import { RUNNING_COLOR, UNREAD_COLOR } from '@/utils/agent-state'
import { formatTime } from '@/utils/time-format'

interface TaskCardProps {
  task: TaskConfig
  isUnread: boolean
  commentPreview: string | null
  onClick: () => void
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

export function TaskCard({ task, isUnread, commentPreview, onClick }: TaskCardProps) {
  const timeDisplay = formatTime(task.lastEventId ? task.updatedAt : task.createdAt)

  // 只订阅当前 task 的 sessions，避免全局 sessions 变化导致所有卡片重渲染
  const taskSessions = useSessionStore((s) => s.sessions[task.id])
  const agentStates = useMemo(
    () =>
      task.agentIds.map((agentId) => ({
        id: agentId,
        session: getLatestSessionProjection(taskSessions ?? [], agentId),
      })),
    [taskSessions, task.agentIds],
  )
  const hasRunningAgent = agentStates.some((agent) => agent.session?.desiredState === 'active')

  const dotColor = getTaskDotColor(task.status, isUnread, hasRunningAgent)

  return (
    <div
      role="button"
      aria-label={`打开任务 ${task.title}`}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className="w-full text-left active:bg-slate-50 transition-colors duration-100 cursor-pointer"
    >
      <div className="flex flex-col gap-1 px-4 py-3">
        {/* 行1: 状态点 + 标题 */}
        <div className="flex items-start gap-2">
          <span
            className="w-2 h-2 rounded-full shrink-0 mt-[7px]"
            style={{ backgroundColor: dotColor }}
          />
          <span
            className={`text-[16px] leading-snug truncate ${
              isUnread ? 'font-semibold text-slate-900' : 'font-medium text-slate-900'
            }`}
          >
            {task.title}
          </span>
        </div>

        {/* 行2: repo#num · agents · 时间 */}
        <div className="flex items-center gap-1.5 text-[12px] text-slate-400 pl-4 truncate">
          <span className="shrink-0">
            {task.repoId}#{task.num}
          </span>
          {agentStates.length > 0 && (
            <>
              <span className="text-slate-300">·</span>
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                {agentStates.map((a) => (
                  <span key={a.id} className="text-[11px] text-slate-500">
                    {a.id} ·{' '}
                    {a.session
                      ? `目标${a.session.desiredState === 'active' ? '运行' : '结束'}`
                      : '无 Session'}
                  </span>
                ))}
              </span>
            </>
          )}
          <span className="text-slate-300">·</span>
          <span className="shrink-0 ml-auto">{timeDisplay}</span>
        </div>

        {/* 行3: preview（条件渲染） */}
        {commentPreview && (
          <p className="text-[13px] text-slate-400 font-normal pl-4 truncate">{commentPreview}</p>
        )}
      </div>
    </div>
  )
}
