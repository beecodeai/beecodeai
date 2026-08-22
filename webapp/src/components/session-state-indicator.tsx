import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import type { SessionPresentationState } from '@/services/session-presentation'
import {
  buildSessionStateLabel,
  SESSION_STATE_SIZE,
  SESSION_STATE_VISUALS,
  type SessionStatePathIcon,
} from './session-state-visuals'

interface SessionStateIndicatorProps {
  state: SessionPresentationState
  name: string
  detail?: string
  reachability?: ComputerReachability
  onClick?: () => void
}

/** 自绘 SVG 渲染：path data 多段用 " M" 分隔，每段是独立 path */
function SessionStatePathSvg({ icon }: { icon: SessionStatePathIcon }) {
  const segments = icon.d
    .split(' M')
    .map((segment) => (segment.startsWith('M') ? segment : `M${segment}`))
  if (icon.fill) {
    return (
      <svg
        className="block size-full"
        viewBox={`0 0 ${icon.viewBox} ${icon.viewBox}`}
        fill="currentColor"
        aria-hidden="true"
      >
        {segments.map((segment) => (
          <path key={segment} d={segment} />
        ))}
      </svg>
    )
  }
  return (
    <svg
      className="block size-full"
      viewBox={`0 0 ${icon.viewBox} ${icon.viewBox}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {segments.map((segment) => (
        <path key={segment} d={segment} />
      ))}
    </svg>
  )
}

export function SessionStateIndicator({
  state,
  name,
  detail,
  reachability,
  onClick,
}: SessionStateIndicatorProps) {
  const visual = SESSION_STATE_VISUALS[state]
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
        className={cn('agent-status-icon relative shrink-0', SESSION_STATE_SIZE.iconClassName)}
        aria-hidden="true"
      >
        {visual.icon.kind === 'lucide' ? (
          <visual.icon.icon className="size-full" strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <SessionStatePathSvg icon={visual.icon} />
        )}
      </span>
      <span className={cn('agent-status-name min-w-0 truncate', SESSION_STATE_SIZE.nameClassName)}>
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
