import { ClipboardCheck, Hammer, Pause, Play } from 'lucide-react'
import { memo, useEffect, useMemo } from 'react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer.js'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { cn } from '@/lib/utils.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { getComputerLabel, sortAgentsByOrderAndName } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { cleanModelName } from '@/services/provider-manager.js'
import { type ProviderConfig, useProviderStore } from '@/services/provider-store.js'

interface TaskAgentSheetProps {
  open: boolean
  task: Pick<
    TaskConfig,
    'id' | 'status' | 'agentIds' | 'pausedAgentIds' | 'executorAgentId' | 'reviewerAgentId'
  >
  agents: AgentConfig[]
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
    previous.onClose === next.onClose &&
    previous.onAfterClose === next.onAfterClose &&
    previous.onMention === next.onMention &&
    previous.onToggleChange === next.onToggleChange &&
    previous.onToggleMentionedRole === next.onToggleMentionedRole
  )
}

function getAgentModelLabel(agent: AgentConfig, providers: ProviderConfig[]): string {
  if (agent.providerId === null) return `内置模型 · ${agent.builtinModel || '默认'}`
  const provider = providers.find((item) => item.id === agent.providerId)
  if (!provider) return '模型配置不存在'
  return `${provider.name} · ${cleanModelName(agent.modelId ?? undefined) ?? '默认'}`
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
  pendingChanges,
  mentionedAgentIds,
  onClose,
  onAfterClose,
  onMention,
  onToggleChange,
  onToggleMentionedRole,
}: TaskAgentSheetProps) {
  const computers = useComputerStore((state) => state.computers)
  const providers = useProviderStore((state) => state.providers)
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

  useEffect(() => {
    if (open && task.status === 'closed') onClose()
  }, [open, task.status, onClose])

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      onAnimationEnd={(nextOpen) => !nextOpen && onAfterClose?.()}
    >
      <DrawerContent aria-describedby={undefined}>
        <DrawerHeader className="pb-2">
          <DrawerTitle className="text-center">@智能体</DrawerTitle>
        </DrawerHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          {orderedAgents.map((agent) => {
            const isMember = members.has(agent.id)
            const canAssignRole =
              isMember ||
              ((members.size > 0 || mentionedAgentIds.length > 1) &&
                mentionedAgentIds.includes(agent.id))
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
                  canAssignRole ? 'grid grid-cols-[minmax(0,1fr)_2.75rem_2.75rem_2.75rem]' : 'flex',
                )}
              >
                <button
                  type="button"
                  aria-label={`引用 ${agent.name}`}
                  onClick={() => {
                    onMention(agent.id)
                    onClose()
                  }}
                  className="min-w-0 flex-1 min-h-11 text-left"
                >
                  <p className="truncate text-[17px] font-medium leading-5 text-slate-900">
                    {agent.name}
                  </p>
                  <p className="truncate text-[13px] leading-4 text-slate-400">
                    {getComputerLabel(agent.computerId, computers)} ·{' '}
                    {getAgentModelLabel(agent, providers)}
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
                    {isMember && (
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
                    {!isMember && <span aria-hidden className="min-h-11 min-w-11" />}
                  </>
                )}
              </div>
            )
          })}
        </div>
      </DrawerContent>
    </Drawer>
  )
}, taskAgentSheetPropsEqual)
