/**
 * Chat Status Bar — 状态提示条
 *
 * 连接断开横幅 + 运行状态提示
 */
interface ChatStatusBarProps {
  connectionStatus: string
  statusText: string | null
}

export function ChatStatusBar({ connectionStatus, statusText }: ChatStatusBarProps) {
  if (connectionStatus === 'connected' && !statusText) {
    return null
  }

  return (
    <>
      {/* Disconnection banner */}
      {connectionStatus !== 'connected' && (
        <div className="px-3 py-1.5 bg-destructive/10 border-b border-destructive/20 shrink-0">
          <p className="text-xs text-destructive text-center">连接已断开，正在尝试重连...</p>
        </div>
      )}

      {/* Status text */}
      {statusText && (
        <div className="px-3 py-1.5 border-t border-border bg-yellow-500/10 shrink-0">
          <p className="text-xs text-yellow-600 text-center">{statusText}</p>
        </div>
      )}
    </>
  )
}
