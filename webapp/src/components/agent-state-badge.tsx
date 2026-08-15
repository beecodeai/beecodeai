/**
 * Agent/Session 的紧凑统一状态徽章。
 *
 * 颜色、图标和动画由 AGENT_STATE_META 统一维护；label 承载 last-known 语义，
 * reachability 只增加离线/已删除标记，不改写最后观测状态。
 */
import { AgentStatusIcon } from '@/components/agent-status-icon'
import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import { AGENT_STATE_META, type AgentState } from '@/utils/agent-state'

interface AgentStateBadgeProps {
  state: AgentState
  name: string
  size?: 'sm' | 'md'
  onClick?: () => void
  /** 完整状态说明，用于 title 和无障碍名称。 */
  label?: string
  /** 已知不可达时显示紧凑附加标记。 */
  reachability?: ComputerReachability
}

export function AgentStateBadge({
  state,
  name,
  size = 'sm',
  onClick,
  label,
  reachability,
}: AgentStateBadgeProps) {
  const meta = AGENT_STATE_META[state]
  const accessibleLabel = `${name}：${label ?? meta.label}`
  const unreachableLabel =
    reachability === 'offline' ? '离线' : reachability === 'deleted' ? '已删除' : null
  const isLive = reachability !== 'offline' && reachability !== 'deleted'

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
        <AgentStatusIcon d={meta.icon} label={meta.label} useFill={meta.useFill} />
      </span>
      <span className="agent-status-name">{name}</span>
      {unreachableLabel && (
        <span className="text-[10px] text-slate-500" aria-hidden="true">
          {unreachableLabel}
        </span>
      )}
    </>
  )
  const shared = {
    'data-state': state,
    'data-reachability': reachability,
    'data-live': String(isLive),
    className,
    style: { color: isLive ? meta.color : '#8e8e93' },
    title: label ?? meta.label,
    'aria-label': accessibleLabel,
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
