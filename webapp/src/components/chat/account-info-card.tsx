/**
 * AccountInfoCard — Compact inline card showing account information.
 */
import { RefreshCw, User } from 'lucide-react'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AccountInfoData {
  email?: string
  organization?: string
  subscriptionType?: string
  apiProvider?: string
}

export interface AccountInfoCardProps {
  info: AccountInfoData | null
  loading: boolean
}

// ---------------------------------------------------------------------------
// AccountRow
// ---------------------------------------------------------------------------

function AccountRow({ label, value }: { label: string; value?: string }) {
  if (!value) return null
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="truncate">{value}</span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// AccountInfoCard
// ---------------------------------------------------------------------------

export function AccountInfoCard({ info, loading }: AccountInfoCardProps) {
  if (loading) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-secondary">
        <RefreshCw size={14} className="text-muted-foreground animate-spin" />
        <span className="text-xs text-muted-foreground">加载中...</span>
      </div>
    )
  }

  if (!info) return null

  const hasAnyData = info.email || info.organization || info.subscriptionType || info.apiProvider
  if (!hasAnyData) return null

  return (
    <div className="flex items-start gap-2.5 px-3 py-2.5 rounded-lg bg-secondary">
      <User size={16} className="text-primary shrink-0 mt-0.5" />
      <div className="flex-1 space-y-1 min-w-0">
        <AccountRow label="邮箱" value={info.email} />
        <AccountRow label="组织" value={info.organization} />
        <AccountRow label="订阅" value={info.subscriptionType} />
        <AccountRow label="API" value={info.apiProvider} />
      </div>
    </div>
  )
}
