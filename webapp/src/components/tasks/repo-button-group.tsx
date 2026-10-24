/**
 * RepoButtonGroup — 建任务 / 编辑任务选库
 *
 * 平铺当前团队的代码库胶囊：默认 4 个，其余「展开全部 N」就地展开/收起，不弹层。
 * 末尾可选「无代码库（临时工作区）」。没有代码库时也给正常的选择入口。
 */

import { useState } from 'react'
import { cn } from '@/lib/utils'
import type { RepoConfig } from '@/services/repo-store.js'

const DEFAULT_TILE_COUNT = 4

interface RepoButtonGroupProps {
  /** 当前团队的代码库（置顶优先 → 名称） */
  repos: RepoConfig[]
  /** 全量代码库；仅用于「展开全部 N」计数兜底 */
  allRepos: RepoConfig[]
  /** 当前选中的真实库；null 表示未选或无库 */
  selectedId?: number | null
  /** 选中回调 */
  onSelect: (id: number) => void
  /** 是否允许「无代码库（临时工作区）」 */
  allowNone?: boolean
  /** 当前是否明确选了「无代码库」 */
  noneSelected?: boolean
  /** 选择「无代码库」 */
  onSelectNone?: () => void
  /** 是否只读（编辑模式且不可更换） */
  disabled?: boolean
  /** 只读原因；仅只读时展示 */
  disabledReason?: string
  /** 会话状态加载中；加载完成前不可选 */
  loading?: boolean
}

export function RepoButtonGroup({
  repos,
  allRepos,
  selectedId,
  onSelect,
  allowNone = false,
  noneSelected = false,
  onSelectNone,
  disabled = false,
  disabledReason,
  loading = false,
}: RepoButtonGroupProps) {
  const [expanded, setExpanded] = useState(false)

  if (disabled || loading) {
    return (
      <div className="px-4 py-3.5">
        <div className="mb-2 text-[13px] text-muted-foreground">代码库</div>
        <div className="text-[15px] text-foreground">
          {loading
            ? '加载中…'
            : noneSelected
              ? '无代码库（临时工作区）'
              : (allRepos.find((repo) => repo.id === selectedId)?.name ?? '—')}
        </div>
        {!loading && disabledReason && (
          <p className="mt-1.5 text-[12px] leading-5 text-amber-600">{disabledReason}</p>
        )}
      </div>
    )
  }

  const tiled = expanded ? repos : repos.slice(0, DEFAULT_TILE_COUNT)
  const hiddenCount = Math.max(0, repos.length - tiled.length)
  const selectedOutsideList =
    selectedId != null && !tiled.some((repo) => repo.id === selectedId)
      ? repos.find((repo) => repo.id === selectedId)
      : undefined
  const chips = selectedOutsideList ? [...tiled, selectedOutsideList] : tiled

  return (
    <div className="px-4 py-3.5">
      <div className="mb-2 text-[13px] text-muted-foreground">代码库</div>
      {repos.length === 0 && !allowNone ? (
        <div className="text-[15px] text-muted-foreground">暂无代码库，请先在设置中创建</div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {chips.map((repo) => {
            const isSelected = repo.id === selectedId && !noneSelected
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
              onClick={() => setExpanded(true)}
              className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-foreground active:bg-muted/50"
            >
              展开全部 {repos.length}
            </button>
          )}
          {expanded && repos.length > DEFAULT_TILE_COUNT && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-muted-foreground active:bg-muted/50"
            >
              收起
            </button>
          )}
          {allowNone && (
            <button
              type="button"
              onClick={() => onSelectNone?.()}
              className={cn(
                'shrink-0 rounded-full px-3.5 py-1.5 text-[14px] transition-colors',
                noneSelected
                  ? 'bg-foreground text-background'
                  : 'border border-border text-foreground active:bg-muted/50',
              )}
            >
              无代码库（临时工作区）
            </button>
          )}
        </div>
      )}
    </div>
  )
}
