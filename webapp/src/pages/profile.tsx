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
  GitFork,
  Info,
  KeyRound,
  Loader2,
  Monitor,
  Server,
  Shield,
  User,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { ConnectionDot } from '@/components/connection-dot'
import type { ConnectionStatus } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { confirmLeaveIfDirty } from '@/navigation/unsaved-guard'
import { getClient, getServerUrl, onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useCredentialStore } from '@/services/credential-store'
import { hasLocalRuntime } from '@/services/local-runtime'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { useServerFeaturesStore } from '@/services/server-features-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'
import { openGiteaSso } from '@/utils/open-gitea-sso'

export type ProfileKey =
  | 'settings'
  | 'local'
  | 'agents'
  | 'computers'
  | 'models'
  | 'repos'
  | 'credentials'
  | 'memory'
  | 'teams'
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
  const teams = useTeamStore((s) => s.teams)
  const providers = useProviderStore((s) => s.providers)
  const computers = useComputerStore((s) => s.computers)
  const users = useUserStore((s) => s.users)
  const credentials = useCredentialStore((s) => s.credentials)

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [serverUrl] = useState(() => getServerUrl())
  const [memoryCount, setMemoryCount] = useState<number | undefined>(undefined)
  const [openingGitea, setOpeningGitea] = useState(false)
  const currentUserId = runtime.user?.id
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const giteaEnabled = useServerFeaturesStore((state) => state.giteaEnabled)
  // 只有手机服务端版有本机控制面；标准版没有这个插件，这一行就不存在。
  const local = hasLocalRuntime()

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

  /** 打开「我的 → 内置 Gitea」：先取一次性 ticket，再在 App 内 WebView 打开。 */
  async function openGitea() {
    if (openingGitea) return
    setOpeningGitea(true)
    try {
      const result = await openGiteaSso()
      if (result !== 'not-configured') return
      if (isSuperAdmin) {
        toast.error('请先完成 Gitea 配置')
        go('/git-config')
      } else {
        toast.error('Gitea 尚未配置，请联系管理员')
      }
    } finally {
      setOpeningGitea(false)
    }
  }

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
                {runtime.user.account}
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
        {local && (
          <ListItem
            icon={Monitor}
            label="本机"
            active={activeKey === 'local'}
            onClick={() => go('/local')}
          />
        )}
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
          count={credentials.filter((item) => item.scope !== 'task').length}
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
          label="团队"
          count={teams.length}
          active={activeKey === 'teams'}
          onClick={() => go('/teams')}
        />
        <ListItem
          icon={Users}
          label="用户"
          count={users.length}
          active={activeKey === 'account'}
          onClick={() => go('/account')}
        />
        {giteaEnabled && (
          <ListItem
            icon={GitFork}
            label="内置 Gitea"
            busy={openingGitea}
            onClick={() => void openGitea()}
          />
        )}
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
          label="关于·下载"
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
  busy,
  onClick,
}: {
  icon: React.ElementType
  label: string
  count?: number
  active?: boolean
  /** 有异步动作进行中：行尾显示转圈并禁用重复点击。 */
  busy?: boolean
  onClick: () => void
}) {
  const handleClick = () => {
    if (busy) return
    onClick()
  }
  return (
    <div
      role="button"
      aria-label={label}
      aria-busy={busy || undefined}
      data-active={active || undefined}
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          handleClick()
        }
      }}
      className={cn(
        'w-full flex items-center justify-between px-4 py-3.5 text-left active:bg-muted transition-colors cursor-pointer',
        active && 'bg-primary/5',
        busy && 'opacity-60',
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
        {busy ? (
          <Loader2 size={16} className="animate-spin text-muted-foreground/50" />
        ) : (
          <ChevronRight size={18} className="text-muted-foreground/50" />
        )}
      </div>
    </div>
  )
}
