/**
 * Profile (我的) — 微信风格设置页面
 *
 * 白色背景、分组列表、分割线、左侧图标、右侧操作。
 */

import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Cpu,
  Database,
  FolderOpen,
  GitBranch,
  Layers,
  RefreshCw,
  Server,
  User,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ConnectionDot } from '@/components/connection-dot'
import type { ConnectionStatus } from '@/lib/sdk'
import {
  clearDaemonUrl,
  disconnect,
  getClient,
  getDaemonUrl,
  onStatus,
} from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useCollectionStore } from '@/services/collection-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { useStageStore } from '@/services/stage-store'
import { deriveHealth, type HealthStatus } from './daemon/resource-format'

export function Profile() {
  const navigate = useNavigate()
  const agents = useAgentStore((s) => s.agents)
  const repos = useRepoStore((s) => s.repos)
  const collections = useCollectionStore((s) => s.collections)
  const stages = useStageStore((s) => s.stages)
  const providers = useProviderStore((s) => s.providers)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const fetchRepos = useRepoStore((s) => s.fetchRepos)
  const fetchCollections = useCollectionStore((s) => s.fetchCollections)
  const fetchStages = useStageStore((s) => s.fetchStages)
  const fetchProviders = useProviderStore((s) => s.fetchProviders)

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [daemonUrl] = useState(() => getDaemonUrl())
  const [systemHealth, setSystemHealth] = useState<HealthStatus | null>(null)

  const modelCount = providers.filter((p) => p.env.ANTHROPIC_MODEL || p.env.OPENAI_MODEL).length

  useEffect(() => {
    fetchAgents().catch((e) => {
      console.warn('[Profile] fetchAgents failed:', e)
    })
    fetchRepos().catch((e) => {
      console.warn('[Profile] fetchRepos failed:', e)
    })
    fetchCollections().catch((e) => {
      console.warn('[Profile] fetchCollections failed:', e)
    })
    fetchStages().catch((e) => {
      console.warn('[Profile] fetchStages failed:', e)
    })
  }, [fetchAgents, fetchRepos, fetchCollections, fetchStages])

  useEffect(() => {
    const unsub = onStatus((status: ConnectionStatus) => {
      setConnectionStatus(status)
    })
    return unsub
  }, [])

  useEffect(() => {
    if (connectionStatus === 'connected') {
      fetchProviders().catch((e) => {
        console.warn('[Profile] fetchProviders failed:', e)
      })
    }
  }, [connectionStatus, fetchProviders])

  useEffect(() => {
    if (connectionStatus !== 'connected') {
      setSystemHealth(null)
      return
    }
    let cancelled = false
    const refreshSystemHealth = () => {
      const client = getClient()
      if (!client) return
      client.daemon
        .resource()
        .then((resource) => {
          if (!cancelled) setSystemHealth(deriveHealth(resource))
        })
        .catch(() => {
          if (!cancelled) setSystemHealth({ level: 'critical', text: '系统资源状态不可读取' })
        })
    }
    refreshSystemHealth()
    const timer = window.setInterval(refreshSystemHealth, 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [connectionStatus])

  function handleSwitchDevice() {
    const confirmed = window.confirm('确定要更换设备吗？将断开当前连接。')
    if (!confirmed) return
    clearDaemonUrl()
    disconnect()
      .catch((e) => {
        console.warn('[Profile] disconnect failed:', e)
      })
      .finally(() => {
        toast.success('已断开连接')
        // 清除配置后刷新页面，App 会重新进入 setup 状态
        window.location.reload()
      })
  }

  return (
    <div className="flex flex-col flex-1 bg-background">
      {/* 顶部用户信息区域 */}
      <div className="px-4 py-5 flex items-center gap-4">
        <div className="w-16 h-16 rounded-full bg-muted flex items-center justify-center shrink-0">
          <User size={28} className="text-muted-foreground/50" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-lg font-bold text-foreground">我的</div>
          <div className="flex items-center gap-1.5 mt-1 overflow-x-auto">
            <ConnectionDot status={connectionStatus} />
            {systemHealth && systemHealth.level !== 'ok' && (
              <button
                type="button"
                onClick={() => navigate('/daemon')}
                className={
                  systemHealth.level === 'busy'
                    ? 'shrink-0 text-yellow-500'
                    : 'shrink-0 text-destructive'
                }
                aria-label={`${systemHealth.text}，打开系统页`}
              >
                <AlertTriangle size={14} />
              </button>
            )}
            <span className="text-sm text-muted-foreground shrink-0">
              {connectionStatus === 'connected' && '已连接'}
              {connectionStatus === 'connecting' && '连接中'}
              {connectionStatus === 'reconnecting' && '重连中'}
              {connectionStatus === 'disconnected' && '未连接'}
            </span>
            {daemonUrl && (
              <span className="text-xs text-muted-foreground/50 whitespace-nowrap">
                {daemonUrl}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* 分隔间隙 */}
      <div className="h-2 bg-muted" />

      {/* 管理分组 */}
      <div className="divide-y divide-border">
        <ListItem
          icon={Bot}
          label="Agent"
          count={agents.length}
          onClick={() => navigate('/agents')}
        />
        <ListItem
          icon={GitBranch}
          label="代码库"
          count={repos.length}
          onClick={() => navigate('/repos')}
        />
        <ListItem
          icon={FolderOpen}
          label="清单"
          count={collections.length}
          onClick={() => navigate('/collections')}
        />
        <ListItem
          icon={Layers}
          label="阶段"
          count={stages.length}
          onClick={() => navigate('/stages')}
        />
        <ListItem icon={Database} label="数据源" onClick={() => navigate('/data-sources')} />
        <ListItem icon={Cpu} label="模型" count={modelCount} onClick={() => navigate('/models')} />
        <ListItem icon={Server} label="系统" onClick={() => navigate('/daemon')} />
      </div>

      {/* 分隔间隙 */}
      <div className="h-2 bg-muted" />

      {/* 设备分组 */}
      <div className="divide-y divide-border">
        <div
          role="button"
          tabIndex={0}
          onClick={handleSwitchDevice}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              handleSwitchDevice()
            }
          }}
          className="w-full flex items-center justify-between px-4 py-3.5 text-left active:bg-muted transition-colors cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <RefreshCw size={20} className="text-muted-foreground shrink-0" />
            <span className="text-[17px] text-foreground">更换设备</span>
          </div>
          <ArrowRight size={18} className="text-muted-foreground/50" />
        </div>
      </div>

      {/* 底部安全区域 */}
      <div className="flex-1 bg-muted" style={{ minHeight: 'var(--safe-area-bottom)' }} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// ListItem — 通用列表项
// ---------------------------------------------------------------------------

function ListItem({
  icon: Icon,
  label,
  count,
  onClick,
}: {
  icon: React.ElementType
  label: string
  count?: number
  onClick: () => void
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className="w-full flex items-center justify-between px-4 py-3.5 text-left active:bg-muted transition-colors cursor-pointer"
    >
      <div className="flex items-center gap-3">
        <Icon size={20} className="text-muted-foreground shrink-0" />
        <span className="text-[17px] text-foreground">{label}</span>
      </div>
      <div className="flex items-center gap-1">
        {count !== undefined && count > 0 && (
          <span className="text-sm text-muted-foreground/50 tabular-nums">{count}</span>
        )}
        <ArrowRight size={18} className="text-muted-foreground/50" />
      </div>
    </div>
  )
}
