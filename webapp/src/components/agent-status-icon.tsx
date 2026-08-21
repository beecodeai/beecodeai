/**
 * AgentStatusIcon — Agent 状态图标
 *
 * 多 path SVG 渲染器，支持把 "M... M... M..." 格式的 path data 拆成多段渲染。
 * 被 SessionStateBadge 复用，所有展示 Session 状态的地方统一调用。
 */

interface AgentStatusIconProps {
  /** SVG path data，多段用 " M" 分隔（每段是独立 path） */
  d: string
  /** 无障碍标签 */
  label: string
  /** 是否使用填充模式（默认 false，使用描边模式） */
  useFill?: boolean
}

export function AgentStatusIcon({ d, label, useFill = false }: AgentStatusIconProps) {
  if (useFill) {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="currentColor"
        role="img"
        aria-label={label}
        className="w-full h-full block"
      >
        <title>{label}</title>
        {d.split(' M').map((seg) => (
          <path key={seg} d={seg.startsWith('M') ? seg : `M${seg}`} />
        ))}
      </svg>
    )
  }

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      role="img"
      aria-label={label}
      className="w-full h-full block"
      style={{
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }}
    >
      <title>{label}</title>
      {d.split(' M').map((seg) => (
        <path key={seg} d={seg.startsWith('M') ? seg : `M${seg}`} />
      ))}
    </svg>
  )
}
