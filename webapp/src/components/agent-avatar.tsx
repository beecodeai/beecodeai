/**
 * AgentAvatar — Agent 彩色方块头像
 *
 * 根据 agentId 自动截取最多 4 个字符，自适应布局：
 * - 1-2 字符：单行居中
 * - 3 字符：上1下2
 * - 4 字符：上2下2
 */

import { getAgentColor } from '@/lib/agent-colors'

function getInitialsLines(name: string): string[] {
  const chars = name.slice(0, 4).toUpperCase()
  switch (chars.length) {
    case 0:
      return ['']
    case 1:
      return [chars]
    case 2:
      return [chars]
    case 3:
      return [chars[0], chars.slice(1)]
    default:
      return [chars.slice(0, 2), chars.slice(2)]
  }
}

interface AgentAvatarProps {
  agentId: number
  className?: string
}

export function AgentAvatar({ agentId, className }: AgentAvatarProps) {
  const idText = String(agentId)
  const bgColor = getAgentColor(idText)
  const lines = getInitialsLines(idText)
  const isMultiline = lines.length > 1

  return (
    <div
      className={[
        'w-12 h-12 flex items-center justify-center text-white font-bold shrink-0 font-mono',
        isMultiline ? 'text-[14px]' : 'text-sm',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ backgroundColor: bgColor, color: '#FFFFFF' }}
    >
      {isMultiline ? (
        <span className="flex flex-col items-center leading-[1.2]">
          {lines.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </span>
      ) : (
        lines[0]
      )}
    </div>
  )
}
