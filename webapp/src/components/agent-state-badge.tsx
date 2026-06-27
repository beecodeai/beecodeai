/**
 * AgentStateBadge — Agent 状态徽章（原子组件）
 *
 * 单一形态，统一无背景。靠 size 和 onClick 区分用途：
 *  - size="sm"（默认）：12px 字号，TaskCard 行 2 紧凑布局
 *  - size="md"：13px 字号，AgentButtonRow 胶囊按钮
 *  - 传 onClick：渲染为 button（点击跳转，44px 触控目标 + 胶囊轮廓 + active 反馈）
 *  - 不传 onClick：渲染为 span（纯展示）
 *
 * 图标、颜色、动画在所有使用点完全一致：
 *  - 颜色来自 AGENT_STATE_META[state].color
 *  - 图标来自 AGENT_STATE_META[state].icon
 *  - 动画：turn-running / preparing / opening 自动触发 breathe + shimmer（CSS 选择器精确匹配）
 */

import { AgentStatusIcon } from '@/components/agent-status-icon'
import { cn } from '@/lib/utils'
import { AGENT_STATE_META, type AgentState } from '@/utils/agent-state'

interface AgentStateBadgeProps {
  state: AgentState
  /** 显示文本（通常是 agentId） */
  name: string
  size?: 'sm' | 'md'
  onClick?: () => void
}

export function AgentStateBadge({ state, name, size = 'sm', onClick }: AgentStateBadgeProps) {
  const meta = AGENT_STATE_META[state]

  const className = cn(
    'agent-status-row inline-flex items-center gap-1 shrink-0 font-medium',
    size === 'sm' ? 'text-[12px]' : 'text-[13px]',
    onClick &&
      'px-2 py-1 rounded-full hover:opacity-80 active:scale-95 transition-all cursor-pointer',
  )

  const style = { color: meta.color }

  const content = (
    <>
      <span
        className={cn('agent-status-icon', size === 'sm' ? 'w-[15px] h-[15px]' : 'w-3.5 h-3.5')}
      >
        <AgentStatusIcon d={meta.icon} label={meta.label} useFill={meta.useFill} />
      </span>
      <span className="agent-status-name">{name}</span>
    </>
  )

  if (onClick) {
    return (
      <div
        role="button"
        tabIndex={0}
        data-state={state}
        className={className}
        style={style}
        onClick={onClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onClick()
          }
        }}
        title={meta.label}
      >
        {content}
      </div>
    )
  }

  return (
    <span data-state={state} className={className} style={style} title={meta.label}>
      {content}
    </span>
  )
}
