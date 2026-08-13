import { ClipboardCheck, Hammer, Loader2, Pause, Play } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer.js'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import { cn } from '@/lib/utils.js'
import { type AgentConfig, isExternalAgent } from '@/services/agent-store.js'
import { getComputerOwnedAgentLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'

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
  onMention: (agentId: string) => void
  onAdd?: (agentId: string) => Promise<void> | void
  onAssignRole: (agentId: string, role: TaskRole) => Promise<void> | void
  onPause: (agentId: string) => Promise<void> | void
  onResume: (agentId: string) => Promise<void> | void
}

function sameIds(left: string[], right: string[]) {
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
    previous.onAdd === next.onAdd &&
    previous.onAssignRole === next.onAssignRole &&
    previous.onPause === next.onPause &&
    previous.onResume === next.onResume
  )
}

export const TaskAgentSheet = memo(function TaskAgentSheet({
  open,
  task,
  agents,
  onClose,
  onAfterClose,
  onMention,
  onAdd,
  onAssignRole,
  onPause,
  onResume,
}: TaskAgentSheetProps) {
  const computers = useComputerStore((state) => state.computers)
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
            const isExternal = isExternalAgent(agent)
            const metadata = isExternal
              ? '外部 Agent'
              : [agent.providerId, agent.builtinModel].filter(Boolean).join(' · ')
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
                  aria-label={`引用 ${agent.id}`}
                  onClick={() => {
                    onMention(agent.id)
                    onClose()
                  }}
                  className="min-w-0 flex-1 min-h-11 text-left"
                >
                  <p className="truncate text-[17px] font-medium leading-6 text-slate-900">
                    {getComputerOwnedAgentLabel(agent, computers)}
                  </p>
                  {metadata && (
                    <p className="mt-0.5 truncate text-[13px] leading-5 text-slate-400">
                      {metadata}
                    </p>
                  )}
                </button>
                {!isMember && onAdd && (
                  <button
                    type="button"
                    aria-label={`添加 ${agent.id}`}
                    aria-disabled={pendingActions.status !== null}
                    onClick={() => void run('status', `add:${agent.id}`, () => onAdd(agent.id))}
                    className="min-w-11 min-h-11 px-1 text-[12px] font-medium text-slate-500 inline-flex flex-col items-center justify-center"
                  >
                    {pendingActions.status === `add:${agent.id}` ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Play size={16} />
                    )}
                    添加
                  </button>
                )}
                {isMember && !isExternal && (
                  <>
                    <button
                      type="button"
                      aria-label={`设 ${agent.id} 为执行者`}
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
                      aria-label={`设 ${agent.id} 为审查者`}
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
                      aria-label={displayedPaused ? `恢复 ${agent.id}` : `待命 ${agent.id}`}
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
                      {displayedPaused ? '恢复' : '待命'}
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
