import { SessionStateIndicator } from '@/components/session-state-indicator'
import type { TaskAgentPresentation } from '@/components/tasks/use-task-agent-presentations'

interface TaskAgentSessionBadgesProps {
  agents: TaskAgentPresentation[]
}

export function TaskAgentSessionBadges({ agents }: TaskAgentSessionBadgesProps) {
  return agents.map(({ id, name, presentation }) =>
    presentation ? (
      <SessionStateIndicator
        key={id}
        state={presentation.state}
        name={name}
        detail={presentation.detail}
        reachability={presentation.reachability}
      />
    ) : null,
  )
}
