import { ClipboardCheck, Hammer, Loader2, Pause, Play } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer.js'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import { cn } from '@/lib/utils.js'
import type { AgentConfig } from '@/services/agent-store.js'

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
  onAssignRole: (agentId: string, role: TaskRole) => Promise<void> | void
  onPause: (agentId: string) => Promise<void> | void
  onResume: (agentId: string) => Promise<void> | void
}

export function TaskAgentSheet({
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
  const [pendingActions, setPendingActions] = useState<Record<ActionKind, string | null>>({
    executor: null,
    reviewer: null,
    status: null,
  })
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
    if (pendingActions[kind]) return
    setPendingActions((current) => ({ ...current, [kind]: key }))
    try {
      await action()
    } finally {
      setPendingActions((current) => ({ ...current, [kind]: null }))
    }
  }

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      onAnimationEnd={(nextOpen) => !nextOpen && onAfterClose?.()}
    >
      <DrawerContent className="max-h-[85vh]" aria-describedby={undefined}>
        <DrawerHeader className="pb-2">
          <DrawerTitle className="text-center">@智能体</DrawerTitle>
        </DrawerHeader>
        <div className="overflow-y-auto px-4 pb-4">
          {orderedAgents.map((agent) => {
            const isMember = members.has(agent.id)
            const paused = task.pausedAgentIds.includes(agent.id)
            const executor = task.executorAgentId === agent.id
            const reviewer = task.reviewerAgentId === agent.id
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
                  <p className="truncate text-[15px] font-medium text-slate-900">{agent.id}</p>
                  {(agent.providerId || agent.builtinModel) && (
                    <p className="truncate text-[12px] text-slate-400">
                      {[agent.providerId, agent.builtinModel].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </button>
                {isMember && (
                  <>
                    <button
                      type="button"
                      aria-label={`设 ${agent.id} 为执行者`}
                      aria-pressed={executor}
                      disabled={pendingActions.executor !== null}
                      onClick={() => {
                        if (executor) return
                        void run('executor', `executor:${agent.id}`, () =>
                          onAssignRole(agent.id, 'executor'),
                        )
                      }}
                      className={cn(
                        'min-w-11 min-h-11 px-1 text-[12px] font-medium inline-flex flex-col items-center justify-center disabled:opacity-50',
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
                      disabled={pendingActions.reviewer !== null}
                      onClick={() => {
                        if (reviewer) return
                        void run('reviewer', `reviewer:${agent.id}`, () =>
                          onAssignRole(agent.id, 'reviewer'),
                        )
                      }}
                      className={cn(
                        'min-w-11 min-h-11 px-1 text-[12px] font-medium inline-flex flex-col items-center justify-center disabled:opacity-50',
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
                      aria-label={paused ? `恢复 ${agent.id}` : `待命 ${agent.id}`}
                      disabled={pendingActions.status !== null}
                      onClick={() =>
                        run('status', `status:${agent.id}`, () =>
                          paused ? onResume(agent.id) : onPause(agent.id),
                        )
                      }
                      className="min-w-11 min-h-11 px-1 text-[12px] font-medium text-slate-500 inline-flex flex-col items-center justify-center disabled:opacity-50"
                    >
                      {pendingActions.status === `status:${agent.id}` ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : paused ? (
                        <Play size={16} />
                      ) : (
                        <Pause size={16} />
                      )}
                      {paused ? '恢复' : '待命'}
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
}
