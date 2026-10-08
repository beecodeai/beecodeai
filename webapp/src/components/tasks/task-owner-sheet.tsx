/**
 * TaskOwnerSheet — 任务负责人选择器（独立 bottom sheet）
 *
 * 一个完整选择器：查看当前负责人、转交给其他人、移除负责人（进行中任务不可移除）。
 * 不写解释性文案；进行中的任务必有负责人，待办任务可为空。
 */
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import { cn } from '@/lib/utils'
import type { RepoConfig } from '@/services/repo-store'

/** 与 server isRepoOwnerCandidate 同义：active ∧（超管 ∨ 库负责人 ∨ 库成员）。 */
export function isRepoVisibleHuman(user: HumanUser, repo: RepoConfig | undefined): boolean {
  if (user.status !== 'active') return false
  if (user.isSuperAdmin) return true
  if (!repo) return false
  if (repo.ownerUserId === user.id) return true
  return repo.members.some((member) => member.userId === user.id)
}

/** 可转交的候选人：可见该 Repo 且不是当前负责人（同屏不出现两个同一人）。 */
export function selectOwnerCandidates(
  users: HumanUser[],
  repo: RepoConfig | undefined,
  ownerUserId: number | null,
): HumanUser[] {
  return users.filter((user) => user.id !== ownerUserId && isRepoVisibleHuman(user, repo))
}

interface TaskOwnerSheetProps {
  visible: boolean
  /** 当前负责人；无则为 null */
  owner: HumanUser | null
  /** 可转交的候选人（已排除当前负责人） */
  candidates: HumanUser[]
  /** 当前登录用户；用于在列表/当前负责人上标「（我）」 */
  currentUserId?: number
  /** 是否允许移除负责人；进行中（有 Agent）的任务为 false，只能转交。 */
  canClear?: boolean
  /** 当前负责人已失权：在既有负责人行上标记，不新增说明行。 */
  ownerAccessDenied?: boolean
  submitting: boolean
  onSelect: (userId: number) => void
  onClear: () => void
  onClose: () => void
}

export function TaskOwnerSheet({
  visible,
  owner,
  candidates,
  currentUserId,
  canClear = true,
  ownerAccessDenied = false,
  submitting,
  onSelect,
  onClear,
  onClose,
}: TaskOwnerSheetProps) {
  const items: PickerItem[] = candidates.map((user) => ({
    id: user.id,
    label: user.id === currentUserId ? `${user.displayName}（我）` : user.displayName,
    subtitle: user.email,
  }))

  return (
    <PickerModal
      visible={visible}
      title="负责人"
      items={items}
      emptyText="没有可转交的用户"
      header={
        <div className="space-y-3">
          {owner && (
            <div>
              <div className="mb-1 text-[12px] text-muted-foreground">当前负责人</div>
              <div className="flex items-center justify-between rounded-xl border border-border px-4 py-3">
                <span
                  className={cn(
                    'text-scroll text-[16px]',
                    ownerAccessDenied ? 'text-amber-700' : 'text-foreground',
                  )}
                >
                  {owner.id === currentUserId ? `${owner.displayName}（我）` : owner.displayName}
                  {ownerAccessDenied ? ' · 已失权' : ''}
                </span>
                {canClear && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={onClear}
                    className="shrink-0 pl-3 text-[13px] font-medium text-primary disabled:opacity-50"
                  >
                    移除
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="text-[12px] text-muted-foreground">{owner ? '转交给' : '选择负责人'}</div>
        </div>
      }
      onSelect={(item) => {
        if (typeof item.id === 'number') onSelect(item.id)
      }}
      onClose={onClose}
    />
  )
}
