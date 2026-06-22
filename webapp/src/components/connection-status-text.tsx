/**
 * ConnectionStatusText — WebSocket 连接状态文字
 *
 * 4 种颜色对应 4 种连接状态：
 * - connected:    绿色
 * - connecting:   琥珀色（脉冲动画）
 * - reconnecting: 琥珀色（脉冲动画）
 * - disconnected: 红色
 */

import type { ConnectionStatus } from '@/lib/sdk/index.js'

interface ConnectionStatusTextProps {
  status: ConnectionStatus
  className?: string
}

const STATUS_COLORS: Record<ConnectionStatus, string> = {
  connected: '#34c759',
  connecting: '#f59e0b',
  reconnecting: '#f59e0b',
  disconnected: '#ef4444',
}

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  connected: '已连接',
  connecting: '连接中',
  reconnecting: '重连中',
  disconnected: '未连接',
}

export function ConnectionStatusText({ status, className }: ConnectionStatusTextProps) {
  const isPulsing = status === 'connecting' || status === 'reconnecting'

  return (
    <span
      className={['text-xs shrink-0 inline-block', isPulsing ? 'animate-pulse' : '', className]
        .filter(Boolean)
        .join(' ')}
      style={{ color: STATUS_COLORS[status] }}
    >
      {STATUS_TEXT[status]}
    </span>
  )
}
