import { ChevronRight, DatabaseBackup, GitBranch, ScrollText, SearchCheck } from 'lucide-react'
import { useNavigate } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PermissionDeniedPage } from '@/components/permission-denied-page'

/**
 * 系统管理 — 服务器级运维入口，仅超级管理员可用。
 * 只列出服务器级管理项：搜索服务、Git 配置、备份状态、审计日志。
 */
export function AdminPage() {
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const navigate = useNavigate()

  if (!isSuperAdmin)
    return <PermissionDeniedPage title="系统管理" hint="系统管理仅超级管理员可用" />

  return (
    <PageLayout>
      <PageHeader title="系统管理" backButton="/home?tab=profile" />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        <div className="mt-2 divide-y divide-border">
          <AdminRow
            icon={SearchCheck}
            label="搜索服务"
            onClick={() => navigate('/search-service')}
          />
          <AdminRow icon={GitBranch} label="Git 配置" onClick={() => navigate('/git-config')} />
          <AdminRow
            icon={DatabaseBackup}
            label="备份状态"
            onClick={() => navigate('/backup-status')}
          />
          <AdminRow icon={ScrollText} label="审计日志" onClick={() => navigate('/audit')} />
        </div>
      </div>
    </PageLayout>
  )
}

function AdminRow({
  icon: Icon,
  label,
  onClick,
}: {
  icon: React.ElementType
  label: string
  onClick: () => void
}) {
  return (
    <div
      role="button"
      aria-label={label}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }}
      className="flex min-h-12 w-full cursor-pointer items-center justify-between px-4 py-3.5 text-left transition-colors active:bg-muted"
    >
      <span className="flex items-center gap-3">
        <Icon size={20} className="shrink-0 text-muted-foreground" />
        <span className="text-[17px] text-foreground">{label}</span>
      </span>
      <ChevronRight size={18} className="text-muted-foreground/50" />
    </div>
  )
}
