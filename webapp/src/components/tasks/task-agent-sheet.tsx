import { ClipboardCheck, Hammer, Loader2, Pause, Play } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer.js'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import { cn } from '@/lib/utils.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { getProviderModel } from '@/services/provider-manager.js'
import { type ProviderConfig, useProviderStore } from '@/services/provider-store.js'

type ActionKind = 'executor' | 'reviewer' | 'status'

interface TaskAgentSheetProps {
  open: boolean
  task: Pick<
    TaskConfig,
    'status' | 'agentIds' | 'pausedAgentIds' | 'executorAgentId' | 'reviewerAgentId'
  >
  agents: AgentConfig[]
  onClose: () => void
  onAfterClose?: () => void
  onMention: (agentId: number) => void
  onAssignRole: (agentId: number, role: TaskRole) => Promise<void> | void
  onPause: (agentId: number) => Promise<void> | void
  onResume: (agentId: number) => Promise<void> | void
}

function sameIds(left: number[], right: number[]) {
  return left.length === right.length && left.every((id, index) => id === right[index])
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
    previous.onClose === next.onClose &&
    previous.onAfterClose === next.onAfterClose &&
    previous.onMention === next.onMention &&
    previous.onAssignRole === next.onAssignRole &&
    previous.onPause === next.onPause &&
    previous.onResume === next.onResume
  )
}

function getAgentModelLabel(agent: AgentConfig, providers: ProviderConfig[]): string {
  if (agent.providerId === null) return `内置模型 · ${agent.builtinModel || '默认'}`
  const provider = providers.find((item) => item.id === agent.providerId)
  if (!provider) return '模型配置不存在'
  return `${provider.name} · ${getProviderModel(agent.providerId, providers) ?? '模型未配置'}`
}

export const TaskAgentSheet = memo(function TaskAgentSheet({
  open,
  task,
  agents,
  onClose,
  onAfterClose,
  onMention,
  onAssignRole,
  onPause,
  onResume,
}: TaskAgentSheetProps) {
  const computers = useComputerStore((state) => state.computers)
  const providers = useProviderStore((state) => state.providers)
  const [pendingActions, setPendingActions] = useState<Record<ActionKind, string | null>>({
    executor: null,
    reviewer: null,
    status: null,
  })
  const pendingActionsRef = useRef(pendingActions)
  const members = useMemo(() => new Set([...task.agentIds, ...task.pausedAgentIds]), [task])
  const orderedAgents = useMemo(
    () => [
      ...agents.filter((agent) => members.has(agent.id)),
      ...agents.filter((agent) => !members.has(agent.id)),
    ],
    [agents, members],
  )

  useEffect(() => {
    if (open && task.status === 'closed') onClose()
  }, [open, task.status, onClose])

  const run = async (kind: ActionKind, key: string, action: () => Promise<void> | void) => {
    if (pendingActionsRef.current[kind]) return
    const pending = { ...pendingActionsRef.current, [kind]: key }
    pendingActionsRef.current = pending
    setPendingActions(pending)
    try {
      await action()
    } finally {
      setPendingActions((current) => {
        const next = { ...current, [kind]: null }
        pendingActionsRef.current = next
        return next
      })
    }
  }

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
            const paused = task.pausedAgentIds.includes(agent.id)
            const executor = task.executorAgentId === agent.id
            const reviewer = task.reviewerAgentId === agent.id
            const pendingStatus = pendingActions.status?.endsWith(`:${agent.id}`)
              ? pendingActions.status.split(':')[0]
              : null
            const displayedPaused =
              pendingStatus === 'pause' ? false : pendingStatus === 'resume' ? true : paused
            return (
              <div
                key={agent.id}
                className="flex items-center gap-1 border-b border-slate-100 py-2 last:border-0"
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
                {isMember && (
                  <>
                    <button
                      type="button"
                      aria-label={`设 ${agent.name} 为执行者`}
                      aria-pressed={executor}
                      aria-disabled={pendingActions.executor !== null}
                      onClick={() => {
                        if (executor) return
                        void run('executor', `executor:${agent.id}`, () =>
                          onAssignRole(agent.id, 'executor'),
                        )
                      }}
                      className={cn(
                        'min-w-11 min-h-11 px-1 text-[12px] font-medium inline-flex flex-col items-center justify-center',
                        executor ? 'text-green-600' : 'text-slate-400',
                      )}
                    >
                      {pendingActions.executor === `executor:${agent.id}` ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : (
                        <Hammer size={16} />
                      )}
                      执行者
                    </button>
                    <button
                      type="button"
                      aria-label={`设 ${agent.name} 为审查者`}
                      aria-pressed={reviewer}
                      aria-disabled={pendingActions.reviewer !== null}
                      onClick={() => {
                        if (reviewer) return
                        void run('reviewer', `reviewer:${agent.id}`, () =>
                          onAssignRole(agent.id, 'reviewer'),
                        )
                      }}
                      className={cn(
                        'min-w-11 min-h-11 px-1 text-[12px] font-medium inline-flex flex-col items-center justify-center',
                        reviewer ? 'text-blue-600' : 'text-slate-400',
                      )}
                    >
                      {pendingActions.reviewer === `reviewer:${agent.id}` ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : (
                        <ClipboardCheck size={16} />
                      )}
                      审查者
                    </button>
                    <button
                      type="button"
                      aria-label={displayedPaused ? `恢复 ${agent.name}` : `停用 ${agent.name}`}
                      aria-disabled={pendingActions.status !== null}
                      onClick={() =>
                        run('status', `${paused ? 'resume' : 'pause'}:${agent.id}`, () =>
                          paused ? onResume(agent.id) : onPause(agent.id),
                        )
                      }
                      className="min-w-11 min-h-11 px-1 text-[12px] font-medium text-slate-500 inline-flex flex-col items-center justify-center"
                    >
                      {pendingStatus ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : displayedPaused ? (
                        <Play size={16} />
                      ) : (
                        <Pause size={16} />
                      )}
                      {displayedPaused ? '恢复' : '停用'}
                    </button>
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
