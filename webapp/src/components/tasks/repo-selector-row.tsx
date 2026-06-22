/**
 * RepoSelectorRow — 项目选择触发行
 *
 * 显示当前选中的项目，点击打开 BottomSheet 选择器。
 * 编辑模式下项目只读，不响应点击。
 */

import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

interface RepoSelectorRowProps {
  /** 当前选中的 repo id */
  selectedRepoId?: string
  /** 是否禁用（编辑模式） */
  disabled?: boolean
  /** 点击回调 */
  onClick: () => void
}

export function RepoSelectorRow({
  selectedRepoId,
  disabled = false,
  onClick,
}: RepoSelectorRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'w-full text-left px-4 py-3.5 transition-colors',
        disabled ? 'opacity-60 cursor-not-allowed' : 'active:bg-muted/50',
      )}
    >
      <div className="text-[13px] text-muted-foreground mb-1">项目</div>
      <div className="flex items-center justify-between">
        <span
          className={cn(
            'text-[17px]',
            selectedRepoId ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {selectedRepoId || '选择项目'}
        </span>
        {!disabled && <ChevronRight size={18} className="text-muted-foreground shrink-0" />}
      </div>
    </button>
  )
}
