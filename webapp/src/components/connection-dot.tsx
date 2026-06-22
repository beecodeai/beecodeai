/**
 * ConnectionDot — WebSocket 连接状态圆点
 *
 * 4 种颜色对应 4 种连接状态：
 * - connected:    绿色
 * - connecting:   琥珀色（脉冲动画）
 * - reconnecting: 琥珀色（脉冲动画）
 * - disconnected: 红色
 */

import type { ConnectionStatus } from '@/lib/sdk/index.js'

interface ConnectionDotProps {
  status: ConnectionStatus
  className?: string
}

const STATUS_COLORS: Record<ConnectionStatus, string> = {
  connected: '#34c759',
  connecting: '#f59e0b',
  reconnecting: '#f59e0b',
  disconnected: '#ef4444',
}

export function ConnectionDot({ status, className }: ConnectionDotProps) {
  const isPulsing = status === 'connecting' || status === 'reconnecting'

  return (
    <span
      className={[
        'w-2 h-2 rounded-full shrink-0 inline-block',
        isPulsing ? 'animate-pulse' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ backgroundColor: STATUS_COLORS[status] }}
    />
  )
}
