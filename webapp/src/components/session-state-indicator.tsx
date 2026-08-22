import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import type { SessionPresentationState } from '@/services/session-presentation'
import {
  buildSessionStateLabel,
  SESSION_STATE_SIZES,
  SESSION_STATE_VISUALS,
} from './session-state-visuals'

interface SessionStateIndicatorProps {
  state: SessionPresentationState
  name: string
  size?: 'sm' | 'md'
  detail?: string
  reachability?: ComputerReachability
  onClick?: () => void
}

export function SessionStateIndicator({
  state,
  name,
  size = 'sm',
  detail,
  reachability,
  onClick,
}: SessionStateIndicatorProps) {
  const visual = SESSION_STATE_VISUALS[state]
  const dimensions = SESSION_STATE_SIZES[size]
  const Icon = visual.icon
  const accessibleLabel = buildSessionStateLabel({ state, name, detail })
  const className = cn(
    'agent-status-row inline-flex min-w-0 shrink-0 items-center gap-1 font-medium',
    visual.colorClassName,
    onClick &&
      'min-h-11 rounded-full px-2 py-1 hover:opacity-80 active:scale-95 transition-[transform,opacity] cursor-pointer',
  )
  const content = (
    <>
      <span
        className={cn('agent-status-icon relative shrink-0', dimensions.iconClassName)}
        aria-hidden="true"
      >
        <Icon className="size-full" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span className={cn('agent-status-name min-w-0 truncate', dimensions.nameClassName)}>
        {name}
      </span>
    </>
  )
  const shared = {
    'data-state': state,
    'data-motion': visual.motion,
    'data-reachability': reachability,
    className,
    title: accessibleLabel,
    'aria-label': accessibleLabel,
  }

  if (onClick) {
    return (
      <button {...shared} type="button" onClick={onClick}>
        {content}
      </button>
    )
  }

  return <span {...shared}>{content}</span>
}
