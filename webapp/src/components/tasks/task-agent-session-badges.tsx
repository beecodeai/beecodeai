import { SessionStateBadge } from '@/components/session-state-badge'
import type { TaskAgentPresentation } from '@/components/tasks/use-task-agent-presentations'

interface TaskAgentSessionBadgesProps {
  agents: TaskAgentPresentation[]
  loaded: boolean
  error?: string
}

export function TaskAgentSessionBadges({ agents, loaded, error }: TaskAgentSessionBadgesProps) {
  if (!loaded) {
    if (error) {
      return (
        <span className="font-medium text-red-600" title={error}>
          Session 加载失败
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 text-slate-400">
        <span className="size-3 rounded-full bg-slate-200 animate-pulse" />
        Session 加载中
      </span>
    )
  }

  return agents.map(({ id, name, presentation }) =>
    presentation ? (
      <SessionStateBadge
        key={id}
        state={presentation.state}
        name={name}
        label={presentation.label}
        detail={presentation.detail}
        reachability={presentation.reachability}
      />
    ) : (
      <span key={id} className="font-medium text-red-600" title={`${name} 没有对应 Session`}>
        {name} · Session 数据异常
      </span>
    ),
  )
}
