/**
 * RepoForm 共用的小件与解析
 *
 * 从 form.tsx 拆出：类型文案、本地路径校验、Tab 栏、分区标题、卡片分隔线、
 * 信息行、保存块，以及负责人冲突的类型与解析。
 */
import { Loader2, Save } from 'lucide-react'
import type { ElementType, ReactNode } from 'react'
import { Button } from '@/components/ui'
import type { RepoType } from '@/lib/schemas/repos-api'
import { isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'

export type RepoDetailTab = 'basic' | 'workspace' | 'sync'

export function validateLocalPathFormat(value: string): string | null {
  return value.trim() ? null : '请输入本地路径'
}

/** 类型展示文案：创建页按钮、只读信息卡、内置 Gitea 未就绪视图共用。 */
export function repoTypeLabel(repoType: RepoType): string {
  if (repoType === 'builtin_gitea') return '内置 Gitea'
  if (repoType === 'git') return 'Git 仓库'
  if (repoType === 'local_path') return '本地路径'
  return '临时目录'
}

type OwnerConflictTask = {
  id: number
  title: string
  ownerUserId: number
  ownerDisplayName: string
}

export type OwnerConflict = { teamId: number; total: number; tasks: OwnerConflictTask[] }

/** 服务端 TaskOwnerNotInTeam 的 details：目标团队 + 不在团队里的开放任务负责人。 */
export function parseOwnerConflict(error: unknown): OwnerConflict | null {
  if (!isSdkError(error) || error.code !== 'TaskOwnerNotInTeam') return null
  const data = error.data as
    | { teamId?: unknown; total?: unknown; tasks?: unknown }
    | null
    | undefined
  if (!data || typeof data.teamId !== 'number' || !Array.isArray(data.tasks)) return null
  const tasks = data.tasks
    .filter(
      (task): task is OwnerConflictTask =>
        Boolean(task) &&
        typeof task === 'object' &&
        typeof (task as OwnerConflictTask).id === 'number' &&
        typeof (task as OwnerConflictTask).title === 'string' &&
        typeof (task as OwnerConflictTask).ownerDisplayName === 'string',
    )
    .map((task) => ({
      id: task.id,
      title: task.title,
      ownerUserId: Number(task.ownerUserId),
      ownerDisplayName: task.ownerDisplayName,
    }))
  return {
    teamId: data.teamId,
    total: typeof data.total === 'number' ? data.total : tasks.length,
    tasks,
  }
}

export function DetailTabBar({
  active,
  onChange,
  showSync,
}: {
  active: RepoDetailTab
  onChange: (tab: RepoDetailTab) => void
  showSync: boolean
}) {
  const tabs: ReadonlyArray<{ key: RepoDetailTab; label: string }> = [
    { key: 'basic', label: '基本信息' },
    { key: 'workspace', label: '工作区' },
    ...(showSync ? [{ key: 'sync' as const, label: '代码同步' }] : []),
  ]
  return (
    <div
      role="tablist"
      aria-label="代码库详情"
      className={cn(
        'grid shrink-0 border-b border-border px-4',
        showSync ? 'grid-cols-3' : 'grid-cols-2',
      )}
    >
      {tabs.map((tab) => {
        const isActive = active === tab.key
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab.key)}
            className={cn(
              'relative inline-flex h-11 items-center justify-center text-[16px] transition-colors',
              isActive ? 'font-semibold text-foreground' : 'text-muted-foreground',
            )}
          >
            <span className="relative inline-flex h-11 items-center">
              {tab.label}
              {isActive && (
                <span
                  aria-hidden
                  className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary"
                />
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 pt-5 pb-2 text-[13px] font-semibold text-muted-foreground">{children}</div>
  )
}

export function CardDivider() {
  return <div className="mx-4 h-px bg-border" />
}

export function InfoRow({
  label,
  value,
  valueIcon: ValueIcon,
}: {
  label: string
  value: string
  valueIcon?: ElementType
}) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
      <span className="text-[15px] text-muted-foreground">{label}</span>
      <span className="ml-auto flex min-w-0 items-center gap-1.5 text-[15px] text-foreground">
        {ValueIcon && <ValueIcon size={16} className="shrink-0 text-muted-foreground" />}
        {value}
      </span>
    </div>
  )
}

export function SaveBlock({
  error,
  disabled,
  saving,
  onClick,
}: {
  error: string
  disabled: boolean
  saving: boolean
  onClick: () => void
}) {
  return (
    <div className="px-4 pt-1 pb-4">
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
          <span className="mt-0.5 shrink-0">⚠</span>
          <span>{error}</span>
        </div>
      )}
      <Button variant="primary" size="lg" className="w-full" onClick={onClick} disabled={disabled}>
        {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
        <Save size={16} className="mr-1.5" />
        保存
      </Button>
    </div>
  )
}
