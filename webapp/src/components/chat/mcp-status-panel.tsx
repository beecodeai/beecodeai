/**
 * McpStatusPanel — Full-screen modal showing MCP server connection status.
 */

import { ChevronDown, ChevronRight, RefreshCw, Server, Wifi, WifiOff, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface McpServerStatusItem {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  error?: string
  tools?: { name: string; description?: string }[]
}

export interface McpStatusPanelProps {
  servers: McpServerStatusItem[]
  loading: boolean
  onReconnect: (serverName: string) => void
  onToggle: (serverName: string, enabled: boolean) => void
  onReloadPlugins?: () => Promise<void>
  onClose: () => void
}

// ---------------------------------------------------------------------------
// Status config
// ---------------------------------------------------------------------------

const STATUS_CONFIG: Record<
  McpServerStatusItem['status'],
  { label: string; color: string; bgColor: string }
> = {
  connected: { label: '已连接', color: 'text-green-700', bgColor: 'bg-green-100' },
  failed: { label: '失败', color: 'text-red-700', bgColor: 'bg-red-100' },
  'needs-auth': { label: '需要认证', color: 'text-orange-700', bgColor: 'bg-orange-100' },
  pending: { label: '等待中', color: 'text-yellow-700', bgColor: 'bg-yellow-100' },
  disabled: { label: '已禁用', color: 'text-muted-foreground', bgColor: 'bg-muted' },
}

// ---------------------------------------------------------------------------
// McpServerRow
// ---------------------------------------------------------------------------

function McpServerRow({
  server,
  onReconnect,
  onToggle,
}: {
  server: McpServerStatusItem
  onReconnect: (name: string) => void
  onToggle: (name: string, enabled: boolean) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const config = STATUS_CONFIG[server.status]
  const isEnabled = server.status !== 'disabled'

  return (
    <div className="border-b border-border last:border-b-0">
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="p-0.5 text-muted-foreground hover:text-foreground transition-colors"
        >
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>

        <Server
          size={16}
          className={cn('shrink-0', isEnabled ? 'text-foreground' : 'text-muted-foreground')}
        />

        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium truncate">{server.name}</div>
          {server.tools && (
            <div className="text-xs text-muted-foreground">{server.tools.length} 个工具</div>
          )}
        </div>

        <span
          className={cn(
            'px-2 py-0.5 rounded-full text-xs font-medium',
            config.color,
            config.bgColor,
          )}
        >
          {config.label}
        </span>

        {server.status === 'failed' && (
          <button
            type="button"
            onClick={() => onReconnect(server.name)}
            className="p-1.5 rounded-lg hover:bg-muted active:bg-muted/80 transition-colors"
            title="重新连接"
          >
            <RefreshCw size={14} className="text-muted-foreground" />
          </button>
        )}

        <button
          type="button"
          onClick={() => onToggle(server.name, !isEnabled)}
          className={cn(
            'relative w-9 h-5 rounded-full transition-colors shrink-0',
            isEnabled ? 'bg-success' : 'bg-muted',
          )}
          title={isEnabled ? '禁用' : '启用'}
        >
          <span
            className={cn(
              'absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform',
              isEnabled ? 'left-[18px]' : 'left-0.5',
            )}
          />
        </button>
      </div>

      {server.error && (
        <div className="px-4 pb-2 pl-[52px] text-xs text-red-500">{server.error}</div>
      )}

      {expanded && server.tools && server.tools.length > 0 && (
        <div className="px-4 pb-3 pl-[52px] space-y-1">
          {server.tools.map((tool) => (
            <div key={tool.name} className="flex items-start gap-2 text-xs">
              <span className="font-mono text-foreground shrink-0">{tool.name}</span>
              {tool.description && (
                <span className="text-muted-foreground truncate">{tool.description}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// McpStatusPanel
// ---------------------------------------------------------------------------

export function McpStatusPanel({
  servers,
  loading,
  onReconnect,
  onToggle,
  onReloadPlugins,
  onClose,
}: McpStatusPanelProps) {
  const [reloading, setReloading] = useState(false)

  const handleReload = useCallback(async () => {
    if (!onReloadPlugins || reloading) return
    setReloading(true)
    try {
      await onReloadPlugins()
      toast.success('插件已重新加载')
    } finally {
      setReloading(false)
    }
  }, [onReloadPlugins, reloading])

  useEffect(() => {
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = ''
    }
  }, [])

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center"
      onClick={onClose}
    >
      <div
        className="bg-background rounded-2xl w-full max-w-lg max-h-[85vh] flex flex-col shadow-xl mx-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b shrink-0">
          <div className="flex items-center gap-2">
            <Wifi size={18} className="text-primary" />
            <h3 className="text-base font-semibold">MCP 服务器状态</h3>
          </div>
          <div className="flex items-center gap-2">
            {onReloadPlugins && (
              <button
                type="button"
                onClick={handleReload}
                disabled={reloading}
                className="p-1.5 rounded-lg hover:bg-muted active:bg-muted/80 transition-colors text-muted-foreground disabled:opacity-50"
                title="重新加载插件"
              >
                <RefreshCw size={16} className={reloading ? 'animate-spin' : ''} />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded-full hover:bg-muted active:bg-muted/80 transition-colors"
            >
              <X size={20} className="text-muted-foreground" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <RefreshCw size={20} className="text-muted-foreground animate-spin" />
              <span className="ml-2 text-sm text-muted-foreground">加载中...</span>
            </div>
          ) : servers.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2">
              <WifiOff size={32} className="text-muted-foreground/30" />
              <p className="text-sm text-muted-foreground">暂无 MCP 服务器</p>
            </div>
          ) : (
            servers.map((server) => (
              <McpServerRow
                key={server.name}
                server={server}
                onReconnect={onReconnect}
                onToggle={onToggle}
              />
            ))
          )}
        </div>
      </div>
    </div>
  )
}
