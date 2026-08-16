/**
 * RepoButtonGroup — 项目按钮组选择器
 *
 * 水平排列的胶囊按钮，点击选中项目。
 * 替代 RepoSelectorRow + PickerModal，操作更快捷。
 */

import { cn } from '@/lib/utils'
import type { RepoConfig } from '@/services/repo-store.js'

interface RepoButtonGroupProps {
  /** 可选项目列表 */
  repos: RepoConfig[]
  /** 当前选中的 repo id */
  selectedId?: number | null
  /** 选中回调 */
  onSelect: (id: number) => void
  /** 是否禁用（编辑模式） */
  disabled?: boolean
}

export function RepoButtonGroup({
  repos,
  selectedId,
  onSelect,
  disabled = false,
}: RepoButtonGroupProps) {
  if (repos.length === 0) {
    return (
      <div className="px-4 py-3.5">
        <div className="text-[13px] text-muted-foreground mb-2">项目</div>
        <div className="text-[15px] text-muted-foreground">暂无项目，请先在设置中添加</div>
      </div>
    )
  }

  return (
    <div className="px-4 py-3.5">
      <div className="text-[13px] text-muted-foreground mb-2">项目</div>
      <div className="max-h-[120px] overflow-y-auto">
        <div className="flex flex-wrap gap-2">
          {repos.map((repo) => {
            const isSelected = repo.id === selectedId
            return (
              <button
                key={repo.id}
                type="button"
                disabled={disabled}
                onClick={() => onSelect(repo.id)}
                className={cn(
                  'px-3.5 py-1.5 rounded-full text-[14px] transition-colors shrink-0',
                  isSelected
                    ? 'bg-foreground text-background'
                    : 'border border-border text-foreground',
                  disabled ? 'opacity-60 cursor-not-allowed' : !isSelected && 'active:bg-muted/50',
                )}
              >
                {repo.name} · #{repo.id}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
