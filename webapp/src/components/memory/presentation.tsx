/**
 * 记忆界面共用展示片段：分组定义、状态徽标、相对时间与卡片容器。
 *
 * 视觉规格见《记忆界面与交互设计 v4》§8。
 */
import type { ReactNode } from 'react'
import type { MemoryEntryLite, MemoryKind, MemoryStatus } from '@/lib/schemas/memories-api'
import { cn } from '@/lib/utils'

export type MemoryGroupKey = 'verified' | 'unverified' | 'draft' | 'forgotten' | 'deleted'

/** 列表分组顺序、标题与默认展开态（草稿 / 已遗忘 / 已删除默认折叠）。 */
export const MEMORY_GROUPS: ReadonlyArray<{
  key: MemoryGroupKey
  label: string
  defaultOpen: boolean
}> = [
  { key: 'verified', label: '已验证', defaultOpen: true },
  { key: 'unverified', label: '未验证', defaultOpen: true },
  { key: 'draft', label: '草稿 · 暂不生效', defaultOpen: false },
  { key: 'forgotten', label: '已遗忘', defaultOpen: false },
  { key: 'deleted', label: '已删除', defaultOpen: false },
]

/** 列表共五组：按 quote 状态映射前四组，「已删除」由 memoryGroupOf 处理；未知状态返回 null（正常不会出现）。 */
export function memoryGroupKey(status: MemoryStatus | null): MemoryGroupKey | null {
  if (
    status === 'verified' ||
    status === 'unverified' ||
    status === 'draft' ||
    status === 'forgotten'
  ) {
    return status
  }
  return null
}

/**
 * 列表条目分组：已删且已生效的 quote 进「已删除」，其余按状态分组；
 * 已删草稿 / 已遗忘不展示，返回 null。
 */
export function memoryGroupOf(
  entry: Pick<MemoryEntryLite, 'status' | 'deletedAt'>,
): MemoryGroupKey | null {
  if (entry.deletedAt !== null) {
    if (entry.status === 'unverified' || entry.status === 'verified') return 'deleted'
    return null
  }
  return memoryGroupKey(entry.status)
}

/** 徽标文案与配色；active（生效强化 / 遗忘）不显示徽标。 */
export function memoryStatusBadge(
  status: MemoryStatus | null,
  kind: MemoryKind,
): { label: string; className: string } | null {
  if (status === 'verified')
    return { label: '已验证', className: 'bg-emerald-100 text-emerald-700' }
  if (status === 'unverified') return { label: '未验证', className: 'bg-amber-100 text-amber-700' }
  if (status === 'draft') {
    return { label: '草稿 · 暂不生效', className: 'bg-muted text-muted-foreground' }
  }
  if (status === 'forgotten') {
    return {
      label: kind === 'quote' ? '已遗忘' : '已撤回',
      className: 'bg-muted text-muted-foreground',
    }
  }
  return null
}

/** 详情页与弹层共用的记录标题。 */
export function memoryKindTitle(kind: MemoryKind): string {
  return kind === 'reinforce' ? '强化记录' : kind === 'forgot' ? '遗忘记录' : '记忆'
}

export function MemoryStatusBadge({
  status,
  kind,
  className,
}: {
  status: MemoryStatus | null
  kind: MemoryKind
  className?: string
}) {
  const badge = memoryStatusBadge(status, kind)
  if (!badge) return null
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold',
        badge.className,
        className,
      )}
    >
      {badge.label}
    </span>
  )
}

/** 列表行元信息：已删除显示删除时间；否则有强化显示数量与相对时间，无强化固定文案。 */
export function memoryRowMeta(entry: {
  reinforceCount: number
  createdAt: number
  deletedAt?: number | null
}): string {
  if (entry.deletedAt !== undefined && entry.deletedAt !== null)
    return `已删除 · ${formatMemoryRelativeTime(entry.deletedAt)}`
  if (entry.reinforceCount <= 0) return '还没有强化'
  return `强化 ${entry.reinforceCount} · ${formatMemoryRelativeTime(entry.createdAt)}`
}

export function formatMemoryRelativeTime(timestamp: number, now = Date.now()): string {
  const elapsedMs = Math.max(0, now - timestamp)
  const minutes = Math.floor(elapsedMs / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(timestamp)
}

/** 白底 1px 边框圆角卡片（无阴影）。 */
export function MemoryCard({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <section className={cn('rounded-xl border border-border bg-background p-3.5', className)}>
      {children}
    </section>
  )
}

/** 详情分节标题。 */
export function MemorySectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="text-[15px] font-semibold leading-6 text-foreground">{children}</h2>
}
