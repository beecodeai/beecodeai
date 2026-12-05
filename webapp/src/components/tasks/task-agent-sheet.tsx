import { ClipboardCheck, Hammer, Pause, Play, Search } from 'lucide-react'
import { memo, type ReactNode, useEffect, useMemo, useState } from 'react'
import { PickerModal } from '@/components/picker-modal'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { cn } from '@/lib/utils.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { getComputerLabel, sortAgentsByOrderAndName } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'

interface TaskAgentSheetProps {
  open: boolean
  task: Pick<
    TaskConfig,
    'id' | 'status' | 'agentIds' | 'pausedAgentIds' | 'executorAgentId' | 'reviewerAgentId'
  >
  agents: AgentConfig[]
  /** 可 @ 的用户候选（active、已排除自己） */
  humans?: HumanUser[]
  currentUserId?: number
  ownerUserId?: number | null
  createdByUserId?: number | null
  onMentionUser?: (userId: number) => void
  /** 随下一次评论发送的暂存操作（含其他来源写入的同一草稿集合） */
  pendingChanges: TaskAgentChange[]
  /** 当前评论草稿正文中已 @ 的 Agent */
  mentionedAgentIds: number[]
  onClose: () => void
  onAfterClose?: () => void
  onMention: (agentId: number) => void
  /** 暂存/取消一条操作；不直接生效 */
  onToggleChange: (change: TaskAgentChange) => void
  /** 为尚未入组但已被 @ 的 Agent 暂存/取消角色 */
  onToggleMentionedRole: (agentId: number, role: TaskRole) => void
  /**
   * 一个模式参数决定整套行为，不在调用处拼布尔：
   * - members（默认）：评论 / 创建层 @ 成员，两个 tab、可停用、点行插入并关闭；
   * - default-agents：任务详情里设置默认智能体，无 tab、无停用、每行直接给角色按钮、点行不关、底部确认。
   */
  mode?: 'members' | 'default-agents'
  /** 仅 default-agents：确认把角色写回表单 */
  onConfirm?: () => void
}

function sameIds(left: number[], right: number[]) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function changesEqual(left: TaskAgentChange, right: TaskAgentChange): boolean {
  if (left.action !== right.action) return false
  if (left.action === 'assign_role' && right.action === 'assign_role')
    return left.role === right.role && left.toAgentId === right.toAgentId
  return (
    left.action !== 'assign_role' &&
    right.action !== 'assign_role' &&
    left.agentId === right.agentId
  )
}

function sameChanges(left: TaskAgentChange[], right: TaskAgentChange[]): boolean {
  return (
    left.length === right.length &&
    left.every((change, index) => changesEqual(change, right[index]))
  )
}

function taskAgentSheetPropsEqual(previous: TaskAgentSheetProps, next: TaskAgentSheetProps) {
  return (
    previous.open === next.open &&
    previous.agents === next.agents &&
    previous.task.status === next.task.status &&
    sameIds(previous.task.agentIds, next.task.agentIds) &&
    sameIds(previous.task.pausedAgentIds, next.task.pausedAgentIds) &&
    previous.task.executorAgentId === next.task.executorAgentId &&
    previous.task.reviewerAgentId === next.task.reviewerAgentId &&
    sameChanges(previous.pendingChanges, next.pendingChanges) &&
    sameIds(previous.mentionedAgentIds, next.mentionedAgentIds) &&
    previous.humans === next.humans &&
    previous.ownerUserId === next.ownerUserId &&
    previous.createdByUserId === next.createdByUserId &&
    previous.onMentionUser === next.onMentionUser &&
    previous.onClose === next.onClose &&
    previous.onAfterClose === next.onAfterClose &&
    previous.onMention === next.onMention &&
    previous.onToggleChange === next.onToggleChange &&
    previous.onToggleMentionedRole === next.onToggleMentionedRole &&
    previous.mode === next.mode &&
    previous.onConfirm === next.onConfirm
  )
}

/** Provider · 模型名；展示信息由服务端提供，看不到他人 Provider 的普通用户也能看到模型。 */
function getAgentModelLabel(agent: AgentConfig): string {
  if (agent.modelKind === 'builtin' || agent.providerId === null)
    return `内置模型 · ${agent.modelName || agent.builtinModel || '默认'}`
  const model = agent.modelName ?? agent.modelId ?? '默认'
  return agent.modelProviderName ? `${agent.modelProviderName} · ${model}` : model
}

/** 列表无结果时的居中提示 */
function EmptyHint({ children }: { children: ReactNode }) {
  return <p className="py-10 text-center text-[14px] text-muted-foreground">{children}</p>
}

/** 待发送标记（琥珀色小圆点），与生效状态区分 */
function PendingDot() {
  return (
    <span
      aria-hidden
      className="absolute right-0.5 top-1.5 h-1.5 w-1.5 rounded-full bg-amber-500"
    />
  )
}

export const TaskAgentSheet = memo(function TaskAgentSheet({
  open,
  task,
  agents,
  humans,
  currentUserId: _currentUserId,
  ownerUserId,
  createdByUserId,
  onMentionUser,
  pendingChanges,
  mentionedAgentIds,
  onClose,
  onAfterClose,
  onMention,
  onToggleChange,
  onToggleMentionedRole,
  mode = 'members',
  onConfirm,
}: TaskAgentSheetProps) {
  const isDefaultAgents = mode === 'default-agents'
  // 两种模式的整套差异只在这里派生，调用处不再逐个传布尔。
  const hideHumans = isDefaultAgents
  const allowPause = !isDefaultAgents
  const closeOnMention = !isDefaultAgents
  const alwaysShowRoles = isDefaultAgents
  const confirmLabel = isDefaultAgents ? '确认' : undefined
  const confirmDisabled = isDefaultAgents && task.executorAgentId === null
  const computers = useComputerStore((state) => state.computers)
  const [tab, setTab] = useState<'agent' | 'user'>('agent')
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (open) {
      setTab('agent')
      setQuery('')
    }
  }, [open])
  const members = useMemo(() => new Set([...task.agentIds, ...task.pausedAgentIds]), [task])
  const orderedAgents = useMemo(() => {
    const mentioned = new Set(mentionedAgentIds)
    return [
      ...sortAgentsByOrderAndName(agents.filter((agent) => mentioned.has(agent.id))),
      ...sortAgentsByOrderAndName(
        agents.filter((agent) => !mentioned.has(agent.id) && members.has(agent.id)),
      ),
      ...sortAgentsByOrderAndName(
        agents.filter((agent) => !mentioned.has(agent.id) && !members.has(agent.id)),
      ),
    ]
  }, [agents, members, mentionedAgentIds])
  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return orderedAgents
    return orderedAgents.filter((agent) => agent.name.toLowerCase().includes(q))
  }, [orderedAgents, query])
  // 「停用 / 恢复」只出现在成员行。当前列表里没有可停用的成员时（创建任务还没有成员），
  // 不再预留那一列，否则行尾会一直空着一块，角色按钮也贴不到右边。
  const showPauseColumn = allowPause && filteredAgents.some((agent) => members.has(agent.id))
  const orderedHumans = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = (humans ?? []).filter(
      (human) =>
        !q ||
        human.displayName.toLowerCase().includes(q) ||
        human.account.toLowerCase().includes(q),
    )
    const rank = (human: HumanUser) =>
      human.id === ownerUserId ? 0 : human.id === createdByUserId ? 1 : 2
    return [...filtered].sort(
      (a, b) => rank(a) - rank(b) || a.displayName.localeCompare(b.displayName),
    )
  }, [humans, query, ownerUserId, createdByUserId])

  useEffect(() => {
    if (open && task.status === 'closed') onClose()
  }, [open, task.status, onClose])

  return (
    <PickerModal
      visible={open}
      title={isDefaultAgents ? '默认智能体' : '@ 团队成员'}
      // 两个 tab + 搜索 + 行内角色按钮：富选择器，桌面走 512 内容对话框。
      desktopDialog
      // 评论 @ 成员用 tabs 当头部；默认智能体只有一个智能体列表，用普通标题，不画 tab 下划线。
      titleHidden={!isDefaultAgents}
      onClose={onClose}
      onCloseAutoFocus={(event) => {
        // 回焦交给调用方的 onAfterClose：桌面还给编辑器，手机由平台分支决定（touch 直接 return）。
        event.preventDefault()
        onAfterClose?.()
      }}
      content={
        <div className="flex min-h-0 flex-1 flex-col">
          {!hideHumans && (
            <div
              role="tablist"
              aria-label="@ 成员类型"
              // 左 / 中 / 右三个空隙相等：标签按自身宽度排布，间距全交给 justify-evenly。
              className="flex shrink-0 justify-evenly border-b border-slate-100 pt-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'agent'}
                onClick={() => setTab('agent')}
                className={cn(
                  // 16px 透明热区把可点范围补回 80px（标签本身只有 48px 宽）。
                  'relative inline-flex min-h-11 items-center text-[16px] transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  tab === 'agent' ? 'font-semibold text-foreground' : 'text-muted-foreground',
                )}
              >
                <span aria-hidden className="absolute inset-y-0 -left-4 -right-4" />
                <span className="relative inline-flex h-11 items-center">
                  智能体
                  {tab === 'agent' && (
                    <span
                      aria-hidden
                      className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary"
                    />
                  )}
                </span>
              </button>
              {!hideHumans && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'user'}
                  onClick={() => setTab('user')}
                  className={cn(
                    // 16px 透明热区把可点范围补回 64px（标签本身只有 32px 宽）。
                    'relative inline-flex min-h-11 items-center text-[16px] transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    tab === 'user' ? 'font-semibold text-foreground' : 'text-muted-foreground',
                  )}
                >
                  <span aria-hidden className="absolute inset-y-0 -left-4 -right-4" />
                  <span className="relative inline-flex h-11 items-center">
                    用户
                    {tab === 'user' && (
                      <span
                        aria-hidden
                        className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary"
                      />
                    )}
                  </span>
                </button>
              )}
            </div>
          )}
          <div className="shrink-0 px-4 pb-2">
            <div className="relative mt-3">
              <Search
                size={16}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={tab === 'agent' ? '搜索智能体' : '搜索用户'}
                className="w-full rounded-lg bg-slate-100 py-2 pl-8 pr-3 text-[15px] outline-none"
              />
            </div>
          </div>
          {/* 面板是唯一滚动区：tabs 和搜索固定，切 tab 不改变高度（两个面板占同一格）。 */}
          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto">
            <div className={cn('col-start-1 row-start-1 px-4 pb-4', tab !== 'user' && 'invisible')}>
              {orderedHumans.map((human) => (
                <button
                  type="button"
                  key={human.id}
                  onClick={() => {
                    onMentionUser?.(human.id)
                    onClose()
                  }}
                  className="flex min-h-11 w-full items-center gap-2 border-b border-slate-100 py-2 text-left last:border-0"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-scroll text-[17px] font-medium leading-5 text-slate-900">
                      {human.displayName}
                    </span>
                    <span className="block truncate text-[13px] leading-4 text-slate-400">
                      {human.account}
                    </span>
                  </span>
                </button>
              ))}
              {orderedHumans.length === 0 && (
                <EmptyHint>{query.trim() ? '没有匹配的用户' : '暂无可选的用户'}</EmptyHint>
              )}
            </div>
            <div className={cn('col-start-1 row-start-1 px-4 pb-4', tab === 'user' && 'invisible')}>
              {filteredAgents.map((agent) => {
                const isMember = members.has(agent.id)
                // 已有成员，或本次 @ 了不止一个 Agent，才给角色按钮；只 @ 一个时
                // 单个 Agent 就是执行者兼审查者，不需要再设角色。
                const canAssignRole =
                  alwaysShowRoles ||
                  isMember ||
                  ((members.size > 0 || mentionedAgentIds.length > 1) &&
                    mentionedAgentIds.includes(agent.id))
                const showPause = isMember && allowPause
                const paused = task.pausedAgentIds.includes(agent.id)
                const pendingMemberChange = pendingChanges.find(
                  (change) => change.action !== 'assign_role' && change.agentId === agent.id,
                )
                const pendingRoleFor = (
                  role: TaskRole,
                ): Extract<TaskAgentChange, { action: 'assign_role' }> | undefined =>
                  pendingChanges.find(
                    (change): change is Extract<TaskAgentChange, { action: 'assign_role' }> =>
                      change.action === 'assign_role' && change.role === role,
                  )
                const pendingExecutor = pendingRoleFor('executor')
                const pendingReviewer = pendingRoleFor('reviewer')
                const executor = pendingExecutor
                  ? pendingExecutor.toAgentId === agent.id
                  : task.executorAgentId === agent.id
                const reviewer = pendingReviewer
                  ? pendingReviewer.toAgentId === agent.id
                  : task.reviewerAgentId === agent.id
                // 预览按暂存后的目标状态显示：pending 停用 → 显示为已停用，pending 恢复 → 显示为启用中
                const displayedPaused = pendingMemberChange
                  ? pendingMemberChange.action === 'pause_agent'
                  : paused
                return (
                  <div
                    key={agent.id}
                    className={cn(
                      'items-center gap-1 border-b border-slate-100 py-2 last:border-0',
                      canAssignRole
                        ? showPauseColumn
                          ? 'grid grid-cols-[minmax(0,1fr)_2.75rem_2.75rem_2.75rem]'
                          : 'grid grid-cols-[minmax(0,1fr)_2.75rem_2.75rem]'
                        : 'flex',
                    )}
                  >
                    <button
                      type="button"
                      aria-label={`引用 ${agent.name}`}
                      onClick={() => {
                        onMention(agent.id)
                        if (closeOnMention) onClose()
                      }}
                      className="min-w-0 flex-1 min-h-11 text-left"
                    >
                      <p className="text-scroll text-[17px] font-medium leading-5 text-slate-900">
                        {agent.name}
                      </p>
                      <p className="truncate text-[13px] leading-4 text-slate-400">
                        {getComputerLabel(agent.computerId, computers)} ·{' '}
                        {getAgentModelLabel(agent)}
                      </p>
                    </button>
                    {canAssignRole && (
                      <>
                        <button
                          type="button"
                          aria-label={`设 ${agent.name} 为执行者${executor && pendingExecutor ? '（待发送）' : ''}`}
                          aria-pressed={executor}
                          onClick={() => {
                            if (!isMember) {
                              onToggleMentionedRole(agent.id, 'executor')
                              return
                            }
                            if (pendingExecutor && pendingExecutor.toAgentId === agent.id) {
                              onToggleChange(pendingExecutor)
                              return
                            }
                            if (executor && !pendingExecutor) return
                            onToggleChange({
                              action: 'assign_role',
                              role: 'executor',
                              toAgentId: agent.id,
                            })
                          }}
                          className={cn(
                            'relative min-w-11 min-h-11 px-1 text-[12px] font-medium inline-flex flex-col items-center justify-center',
                            executor ? 'text-green-600' : 'text-slate-400',
                          )}
                        >
                          <Hammer size={16} />
                          {pendingExecutor?.toAgentId === agent.id && <PendingDot />}
                          执行者
                        </button>
                        <button
                          type="button"
                          aria-label={`设 ${agent.name} 为审查者${reviewer && pendingReviewer ? '（待发送）' : ''}`}
                          aria-pressed={reviewer}
                          onClick={() => {
                            if (!isMember) {
                              onToggleMentionedRole(agent.id, 'reviewer')
                              return
                            }
                            if (pendingReviewer && pendingReviewer.toAgentId === agent.id) {
                              onToggleChange(pendingReviewer)
                              return
                            }
                            if (reviewer && !pendingReviewer) return
                            onToggleChange({
                              action: 'assign_role',
                              role: 'reviewer',
                              toAgentId: agent.id,
                            })
                          }}
                          className={cn(
                            'relative min-w-11 min-h-11 px-1 text-[12px] font-medium inline-flex flex-col items-center justify-center',
                            reviewer ? 'text-blue-600' : 'text-slate-400',
                          )}
                        >
                          <ClipboardCheck size={16} />
                          {pendingReviewer?.toAgentId === agent.id && <PendingDot />}
                          审查者
                        </button>
                        {showPause && (
                          <button
                            type="button"
                            aria-label={`${displayedPaused ? '恢复' : '停用'} ${agent.name}${pendingMemberChange ? '（待发送）' : ''}`}
                            onClick={() => {
                              if (pendingMemberChange) {
                                onToggleChange(pendingMemberChange)
                                return
                              }
                              onToggleChange(
                                paused
                                  ? { action: 'resume_agent', agentId: agent.id }
                                  : { action: 'pause_agent', agentId: agent.id },
                              )
                            }}
                            className="relative min-w-11 min-h-11 px-1 text-[12px] font-medium text-slate-500 inline-flex flex-col items-center justify-center"
                          >
                            {displayedPaused ? <Play size={16} /> : <Pause size={16} />}
                            {pendingMemberChange && <PendingDot />}
                            {displayedPaused ? '恢复' : '停用'}
                          </button>
                        )}
                      </>
                    )}
                    {canAssignRole && showPauseColumn && !showPause && <span aria-hidden />}
                  </div>
                )
              })}
              {filteredAgents.length === 0 && (
                <EmptyHint>{query.trim() ? '没有匹配的智能体' : '暂无可选的智能体'}</EmptyHint>
              )}
            </div>
          </div>
          {confirmLabel && (
            <div className="shrink-0 border-t border-slate-100 px-4 py-3">
              <button
                type="button"
                disabled={confirmDisabled}
                onClick={() => {
                  onConfirm?.()
                  onClose()
                }}
                className="w-full rounded-full bg-primary py-2.5 text-[15px] font-semibold text-primary-foreground disabled:opacity-40"
              >
                {confirmLabel}
              </button>
            </div>
          )}
        </div>
      }
    />
  )
}, taskAgentSheetPropsEqual)
