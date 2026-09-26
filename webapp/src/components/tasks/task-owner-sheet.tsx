/**
 * TaskOwnerSheet — 任务负责人选择器（独立 bottom sheet）
 *
 * 一个完整选择器：查看当前负责人、转交给其他人、移除负责人。
 * 不写解释性文案；负责人是可空字段，可有 Agent 也可以没有负责人。
 */
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import type { HumanUser } from '@/lib/sdk/modules/auth'

/** 可转交的候选人：active 且不是当前负责人（同屏不出现两个同一人）。 */
export function selectOwnerCandidates(users: HumanUser[], ownerUserId: number | null): HumanUser[] {
  return users.filter((user) => user.status === 'active' && user.id !== ownerUserId)
}

interface TaskOwnerSheetProps {
  visible: boolean
  /** 当前负责人；无则为 null */
  owner: HumanUser | null
  /** 可转交的候选人（已排除当前负责人） */
  candidates: HumanUser[]
  /** 当前登录用户；用于在列表/当前负责人上标「（我）」 */
  currentUserId?: number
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
      emptyText="没有可转交的成员"
      header={
        <div className="space-y-3">
          {owner && (
            <div>
              <div className="mb-1 text-[12px] text-muted-foreground">当前负责人</div>
              <div className="flex items-center justify-between rounded-xl border border-border px-4 py-3">
                <span className="truncate text-[16px] text-foreground">
                  {owner.id === currentUserId ? `${owner.displayName}（我）` : owner.displayName}
                </span>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onClear}
                  className="shrink-0 pl-3 text-[13px] font-medium text-primary disabled:opacity-50"
                >
                  移除
                </button>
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
