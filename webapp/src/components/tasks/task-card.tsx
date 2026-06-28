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
import { AgentStateBadge } from '@/components/agent-state-badge'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { ORPHANED_STAGE_COLOR } from '@/lib/stage-color'
import { getAgentStateFromSessions, useSessionStore } from '@/services/session-store'
import { useStageStore } from '@/services/stage-store.js'
import { type AgentState, isAgentActive, RUNNING_COLOR, UNREAD_COLOR } from '@/utils/agent-state'
import { formatTime } from '@/utils/time-format'

/** 预设色板，按 slug hash 分配 */
const STAGE_COLORS = [
  '#6366f1', // indigo
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#f59e0b', // amber
  '#10b981', // emerald
  '#3b82f6', // blue
  '#ef4444', // red
  '#14b8a6', // teal
]

function getStageColor(stageId: string): string {
  let hash = 0
  for (let i = 0; i < stageId.length; i++) {
    hash = (hash * 31 + stageId.charCodeAt(i)) | 0
  }
  return STAGE_COLORS[Math.abs(hash) % STAGE_COLORS.length]
}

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

  // 订阅 sessions 变化，确保 Agent 状态更新时组件重渲染
  const sessions = useSessionStore((s) => s.sessions)
  const agentStates = useMemo(
    () =>
      task.agentIds.map((agentId) => {
        const state: AgentState = getAgentStateFromSessions(sessions, task.id, agentId)
        return { id: agentId, state }
      }),
    [sessions, task.id, task.agentIds],
  )
  const hasRunningAgent = agentStates.some((a) => isAgentActive(a.state))

  const dotColor = getTaskDotColor(task.status, isUnread, hasRunningAgent)

  // 订阅 stages 变化，确保 Stage 更新时组件重渲染
  const stages = useStageStore((s) => s.stages)
  const stage = useMemo(
    () => (task.stage ? stages.find((s) => s.id === task.stage) : null),
    [stages, task.stage],
  )
  const isOrphaned = task.stage !== null && stage === undefined

  return (
    <div
      role="button"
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
        {/* 行1: 状态点 + 标题 + stage */}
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
          {stage && (
            <span
              className="px-1.5 py-0.5 rounded text-[11px] shrink-0 font-medium"
              style={{
                backgroundColor: `${getStageColor(stage.id)}15`,
                color: getStageColor(stage.id),
              }}
            >
              {stage.id}
            </span>
          )}
          {isOrphaned && (
            <span
              className="px-1.5 py-0.5 rounded text-[11px] shrink-0 line-through opacity-60 font-medium"
              style={{
                backgroundColor: `${ORPHANED_STAGE_COLOR}15`,
                color: ORPHANED_STAGE_COLOR,
              }}
            >
              {task.stage}(已删除)
            </span>
          )}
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
                  <AgentStateBadge key={a.id} state={a.state} name={a.id} size="sm" />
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
