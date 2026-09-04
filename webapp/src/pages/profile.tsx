/**
 * Profile (我的) — 微信风格设置页面
 *
 * 白色背景、分组列表、分割线、左侧图标、右侧操作。
 */

import {
  ArrowRight,
  BarChart3,
  Bot,
  Brain,
  Cpu,
  FolderOpen,
  GitBranch,
  Info,
  Key,
  LockKeyhole,
  LogOut,
  RefreshCw,
  SearchCheck,
  Server,
  User,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { ConnectionDot } from '@/components/connection-dot'
import type { ConnectionStatus } from '@/lib/sdk'
import { clearServerUrl, disconnect, getServerUrl, onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useCollectionStore } from '@/services/collection-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'

export function Profile() {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const agents = useAgentStore((s) => s.agents)
  const repos = useRepoStore((s) => s.repos)
  const collections = useCollectionStore((s) => s.collections)
  const providers = useProviderStore((s) => s.providers)

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [serverUrl] = useState(() => getServerUrl())

  const modelCount = providers.length

  useEffect(() => {
    const unsub = onStatus((status: ConnectionStatus) => {
      setConnectionStatus(status)
    })
    return unsub
  }, [])

  function handleSwitchDevice() {
    const confirmed = window.confirm('确定要更换 Server吗？将断开当前连接。')
    if (!confirmed) return
    clearServerUrl()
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
          <div className="text-lg font-bold text-foreground">
            {runtime.user?.displayName ?? '我的'}
          </div>
          {runtime.user && (
            <div className="text-sm text-muted-foreground">{runtime.user.email}</div>
          )}
          <div className="flex items-center gap-1.5 mt-1 overflow-x-auto">
            <ConnectionDot status={connectionStatus} />
            <span className="text-sm text-muted-foreground shrink-0">
              {connectionStatus === 'connected' && '已连接'}
              {connectionStatus === 'connecting' && '连接中'}
              {connectionStatus === 'reconnecting' && '重连中'}
              {connectionStatus === 'disconnected' && '未连接'}
            </span>
            {serverUrl && (
              <span className="text-xs text-muted-foreground/50 whitespace-nowrap">
                {serverUrl}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* 分隔间隙 */}
      <div className="h-2 bg-muted" />

      <div className="divide-y divide-border">
        <ListItem icon={Users} label="账号管理" onClick={() => navigate('/account')} />
        <ListItem
          icon={LockKeyhole}
          label="修改密码"
          onClick={() => navigate('/account/change-password')}
        />
        <ListItem icon={LogOut} label="退出登录" onClick={() => void runtime.logout()} />
      </div>

      <div className="h-2 bg-muted" />

      {/* 管理分组 */}
      <div className="divide-y divide-border">
        <ListItem
          icon={Bot}
          label="Agent"
          count={agents.length}
          onClick={() => navigate('/agents')}
        />
        <ListItem icon={Brain} label="记忆池" onClick={() => navigate('/memory-pools')} />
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
        <ListItem icon={Key} label="凭证" onClick={() => navigate('/credentials')} />
        <ListItem icon={Cpu} label="模型" count={modelCount} onClick={() => navigate('/models')} />
        <ListItem icon={Server} label="电脑" onClick={() => navigate('/computers')} />
        <ListItem icon={BarChart3} label="用量分析" onClick={() => navigate('/usage')} />
        <ListItem icon={SearchCheck} label="搜索服务" onClick={() => navigate('/search-service')} />
        <ListItem icon={Info} label="版本信息" onClick={() => navigate('/version')} />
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
            <span className="text-[17px] text-foreground">更换 Server</span>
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
      aria-label={label}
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
