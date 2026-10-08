/**
 * Profile (我的) — 微信风格设置页面
 *
 * 顶部个人资料入口 + 按使用顺序排列的连续管理列表。
 */

import {
  BarChart3,
  Bot,
  Brain,
  ChevronRight,
  Cpu,
  FolderOpen,
  GitBranch,
  Info,
  KeyRound,
  Server,
  Shield,
  User,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { ConnectionDot } from '@/components/connection-dot'
import type { ConnectionStatus } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { confirmLeaveIfDirty } from '@/navigation/unsaved-guard'
import { getClient, getServerUrl, onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useCollectionStore } from '@/services/collection-store'
import { useComputerStore } from '@/services/computer-store'
import { useCredentialStore } from '@/services/credential-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { useUserStore } from '@/services/user-store'

export type ProfileKey =
  | 'settings'
  | 'agents'
  | 'computers'
  | 'models'
  | 'repos'
  | 'credentials'
  | 'memory'
  | 'collections'
  | 'account'
  | 'performance'
  | 'admin'
  | 'about'

interface ProfileProps {
  active: boolean
  activeKey?: ProfileKey
}

export function Profile({ active, activeKey }: ProfileProps) {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const go = (path: string) => {
    void confirmLeaveIfDirty().then((ok) => {
      if (ok) navigate(path)
    })
  }
  const agents = useAgentStore((s) => s.agents)
  const repos = useRepoStore((s) => s.repos)
  const collections = useCollectionStore((s) => s.collections)
  const providers = useProviderStore((s) => s.providers)
  const computers = useComputerStore((s) => s.computers)
  const users = useUserStore((s) => s.users)
  const credentials = useCredentialStore((s) => s.credentials)

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [serverUrl] = useState(() => getServerUrl())
  const [memoryCount, setMemoryCount] = useState<number | undefined>(undefined)
  const currentUserId = runtime.user?.id
  const isSuperAdmin = runtime.user?.isSuperAdmin === true

  const modelCount = providers.length

  useEffect(() => {
    const unsub = onStatus((status: ConnectionStatus) => {
      setConnectionStatus(status)
    })
    return unsub
  }, [])

  useEffect(() => {
    if (!active || currentUserId === undefined) return
    const client = getClient()
    if (!client) return
    let cancelled = false
    void client.memory
      .list({ userId: currentUserId, kind: 'quote', status: ['unverified', 'verified'] })
      .then((items) => {
        if (!cancelled) setMemoryCount(items.length)
      })
      .catch(() => {
        if (!cancelled) setMemoryCount(undefined)
      })
    return () => {
      cancelled = true
    }
  }, [active, currentUserId])

  return (
    <main
      className="flex flex-1 flex-col overflow-auto bg-background"
      style={{ paddingBottom: 'var(--safe-area-bottom)' }}
    >
      {/* 顶部用户信息区域 */}
      <div
        role="button"
        aria-label="个人设置"
        data-active={activeKey === 'settings' || undefined}
        tabIndex={0}
        onClick={() => go('/settings')}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            navigate('/settings')
          }
        }}
        className={cn(
          'flex cursor-pointer items-center gap-3 px-4 py-5 transition-colors active:bg-muted',
          activeKey === 'settings' && 'bg-primary/5',
        )}
      >
        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-muted">
          <User size={26} className="text-muted-foreground/50" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="min-w-0 text-scroll text-base font-semibold text-foreground">
              {runtime.user?.displayName ?? '我的'}
            </span>
            {runtime.user && (
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {runtime.user.email}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 mt-1 min-w-0">
            <ConnectionDot status={connectionStatus} />
            <span className="shrink-0 text-sm text-muted-foreground">
              {connectionStatus === 'connected' && '已连接'}
              {connectionStatus === 'connecting' && '连接中'}
              {connectionStatus === 'reconnecting' && '重连中'}
              {connectionStatus === 'disconnected' && '未连接'}
            </span>
            {serverUrl && (
              <span className="min-w-0 truncate text-xs text-muted-foreground/50">{serverUrl}</span>
            )}
          </div>
        </div>
        <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
      </div>

      {/* 分隔间隙 */}
      <div className="h-2 bg-muted" />

      <div className="divide-y divide-border">
        <ListItem
          icon={Bot}
          label="智能体"
          count={agents.length}
          active={activeKey === 'agents'}
          onClick={() => go('/agents')}
        />
        <ListItem
          icon={Server}
          label="电脑"
          count={computers.filter((computer) => computer.deletedAt === null).length}
          active={activeKey === 'computers'}
          onClick={() => go('/computers')}
        />
        <ListItem
          icon={Cpu}
          label="模型"
          count={modelCount}
          active={activeKey === 'models'}
          onClick={() => go('/models')}
        />
        <ListItem
          icon={GitBranch}
          label="代码库"
          count={repos.filter((repo) => repo.deletedAt === null).length}
          active={activeKey === 'repos'}
          onClick={() => go('/repos')}
        />
        <ListItem
          icon={KeyRound}
          label="凭证"
          count={credentials.length}
          active={activeKey === 'credentials'}
          onClick={() => go('/credentials')}
        />
        <ListItem
          icon={Brain}
          label="记忆"
          count={memoryCount}
          active={activeKey === 'memory'}
          onClick={() => {
            if (currentUserId !== undefined) go(`/users/${currentUserId}/memories`)
          }}
        />
        <ListItem
          icon={FolderOpen}
          label="清单"
          count={collections.length}
          active={activeKey === 'collections'}
          onClick={() => go('/collections')}
        />
        <ListItem
          icon={Users}
          label="用户"
          count={users.length}
          active={activeKey === 'account'}
          onClick={() => go('/account')}
        />
        <ListItem
          icon={BarChart3}
          label="用量统计"
          active={activeKey === 'performance'}
          onClick={() => go('/performance')}
        />
        {isSuperAdmin && (
          <ListItem
            icon={Shield}
            label="系统管理"
            active={activeKey === 'admin'}
            onClick={() => go('/admin')}
          />
        )}
        <ListItem
          icon={Info}
          label="关于"
          active={activeKey === 'about'}
          onClick={() => go('/about')}
        />
      </div>
    </main>
  )
}

// ---------------------------------------------------------------------------
// ListItem — 通用列表项
// ---------------------------------------------------------------------------

function ListItem({
  icon: Icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: React.ElementType
  label: string
  count?: number
  active?: boolean
  onClick: () => void
}) {
  return (
    <div
      role="button"
      aria-label={label}
      data-active={active || undefined}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className={cn(
        'w-full flex items-center justify-between px-4 py-3.5 text-left active:bg-muted transition-colors cursor-pointer',
        active && 'bg-primary/5',
      )}
    >
      <div className="flex items-center gap-3">
        <Icon size={20} className="text-muted-foreground shrink-0" />
        <span className="text-[17px] text-foreground">{label}</span>
      </div>
      <div className="flex items-center gap-1">
        {count !== undefined && (
          <span className="text-sm text-muted-foreground/50 tabular-nums">{count}</span>
        )}
        <ChevronRight size={18} className="text-muted-foreground/50" />
      </div>
    </div>
  )
}
