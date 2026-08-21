import { AgentStatusIcon } from '@/components/agent-status-icon'
import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import type { SessionPresentationState } from '@/services/session-presentation'

const SESSION_STATE_META: Record<
  SessionPresentationState,
  { color: string; icon: string; useFill?: boolean }
> = {
  starting: {
    color: '#64d2ff',
    icon: 'M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83',
  },
  idle: {
    color: '#30b0c7',
    icon: 'M8 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z M8 0a8 8 0 110 16A8 8 0 018 0zM1.5 8a6.5 6.5 0 1013 0 6.5 6.5 0 00-13 0z',
    useFill: true,
  },
  running: { color: '#34c759', icon: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' },
  stopping: {
    color: '#8e8e93',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M15 9l-6 6 M9 9l6 6',
  },
  closed: {
    color: '#8e8e93',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M9 12h6',
  },
  ended: {
    color: '#8e8e93',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M9 12l2 2 4-4',
  },
  failed: {
    color: '#ff3b30',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M12 8v4 M12 16h.01',
  },
  unknown: {
    color: '#8e8e93',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M9.5 9a2.5 2.5 0 115 0c0 2-2.5 2-2.5 4 M12 17h.01',
  },
}

interface SessionStateBadgeProps {
  state: SessionPresentationState
  name: string
  size?: 'sm' | 'md'
  onClick?: () => void
  label: string
  detail?: string
  reachability?: ComputerReachability
}

export function SessionStateBadge({
  state,
  name,
  size = 'sm',
  onClick,
  label,
  detail,
  reachability,
}: SessionStateBadgeProps) {
  const meta = SESSION_STATE_META[state]
  const fullLabel = detail ? `${label}：${detail}` : label
  const isLive = state === 'starting' || state === 'running'
  const className = cn(
    'agent-status-row inline-flex items-center gap-1 shrink-0 font-medium',
    size === 'sm' ? 'text-[12px]' : 'text-[13px]',
    onClick &&
      'px-2 py-1 rounded-full hover:opacity-80 active:scale-95 transition-all cursor-pointer',
  )
  const content = (
    <>
      <span
        className={cn('agent-status-icon', size === 'sm' ? 'w-[15px] h-[15px]' : 'w-3.5 h-3.5')}
      >
        <AgentStatusIcon d={meta.icon} label={label} useFill={meta.useFill} />
      </span>
      <span className="agent-status-name">{name}</span>
      <span className="text-[10px] text-slate-500" aria-hidden="true">
        {label}
      </span>
    </>
  )
  const shared = {
    'data-state': state,
    'data-reachability': reachability,
    'data-live': String(isLive),
    className,
    style: { color: meta.color },
    title: fullLabel,
    'aria-label': `${name}：${fullLabel}`,
  }

  if (onClick) {
    return (
      <div
        {...shared}
        role="button"
        tabIndex={0}
        onClick={onClick}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onClick()
          }
        }}
      >
        {content}
      </div>
    )
  }

  return <span {...shared}>{content}</span>
}
