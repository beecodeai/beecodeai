/**
 * RepoButtonGroup — 建任务 / 编辑任务选库
 *
 * 平铺当前团队的代码库胶囊：默认 4 个，第 5 个起「更多…」打开 RepoPicker 单选弹层。
 * 选中项不在前 4 个时，行末补一个胶囊，保证当前选择始终可见。
 * 没有代码库时显示提示；任务必须有库才能提交。
 */

import { useState } from 'react'
import { RepoPicker } from '@/components/repo-picker.js'
import { cn } from '@/lib/utils'
import type { RepoConfig } from '@/services/repo-store.js'

const DEFAULT_TILE_COUNT = 4

interface RepoButtonGroupProps {
  /** 当前团队的代码库（置顶优先 → 名称） */
  repos: RepoConfig[]
  /** 全量代码库；只读模式下用于显示当前库名称 */
  allRepos: RepoConfig[]
  /** 当前选中的真实库；null 表示未选或无库 */
  selectedId?: number | null
  /** 选中回调 */
  onSelect: (id: number) => void
  /** 是否只读（编辑模式且不可更换） */
  disabled?: boolean
  /** 只读原因；仅只读时展示 */
  disabledReason?: string
  /** 会话状态加载中；加载完成前不可选 */
  loading?: boolean
  /** 无候选时的提示；默认引导去创建临时目录库。 */
  emptyText?: string
}

export function RepoButtonGroup({
  repos,
  allRepos,
  selectedId,
  onSelect,
  disabled = false,
  disabledReason,
  loading = false,
  emptyText,
}: RepoButtonGroupProps) {
  const [pickerOpen, setPickerOpen] = useState(false)

  if (disabled || loading) {
    return (
      <div className="px-4 py-3.5">
        <div className="mb-2 text-[13px] text-muted-foreground">代码库</div>
        <div className="text-[15px] text-foreground">
          {loading ? '加载中…' : (allRepos.find((repo) => repo.id === selectedId)?.name ?? '—')}
        </div>
        {!loading && disabledReason && (
          <p className="mt-1.5 text-[12px] leading-5 text-amber-600">{disabledReason}</p>
        )}
      </div>
    )
  }

  const tiled = repos.slice(0, DEFAULT_TILE_COUNT)
  const selectedOutsideList =
    selectedId != null && !tiled.some((repo) => repo.id === selectedId)
      ? repos.find((repo) => repo.id === selectedId)
      : undefined
  const chips = selectedOutsideList ? [...tiled, selectedOutsideList] : tiled
  const hiddenCount = Math.max(0, repos.length - chips.length)

  return (
    <div className="px-4 py-3.5">
      <div className="mb-2 text-[13px] text-muted-foreground">代码库</div>
      {repos.length === 0 ? (
        <div className="text-[15px] text-muted-foreground">
          {emptyText ?? '这个团队还没有代码库。请先到代码库页创建「临时目录」库，再回来建任务。'}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {chips.map((repo) => {
            const isSelected = repo.id === selectedId
            return (
              <button
                key={repo.id}
                type="button"
                onClick={() => onSelect(repo.id)}
                className={cn(
                  'shrink-0 rounded-full px-3.5 py-1.5 text-[14px] transition-colors',
                  isSelected
                    ? 'bg-foreground text-background'
                    : 'border border-border text-foreground active:bg-muted/50',
                )}
              >
                {repo.name}
              </button>
            )
          })}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-foreground active:bg-muted/50"
            >
              更多…
            </button>
          )}
        </div>
      )}
      <RepoPicker
        visible={pickerOpen}
        title="选择代码库"
        repos={repos}
        disabledId={selectedId}
        showCurrent
        currentFirst
        onSelect={(id) => {
          onSelect(id)
          setPickerOpen(false)
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  )
}
