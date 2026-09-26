/**
 * RepoCheckList — 代码库内联多选列表（清单关联库 / 凭证可用库共用）。
 *
 * 规则：全量候选 → 搜索框常显（清空 ✕、不自动聚焦）；已选排在列表顶部；
 * 不弹模态、不显示「已选 N」；lockedIds 固定勾选且不可取消（凭证归属库）。
 */

import { Check, Search, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { type RepoSortable, repoMatchesQuery, repoSourceLabel } from '@/lib/repo-source.js'
import { cn } from '@/lib/utils'

interface RepoCheckListProps {
  repos: RepoSortable[]
  selectedIds: number[]
  onToggle: (repoId: number) => void
  /** 固定勾选、不可取消（凭证归属库）。 */
  lockedIds?: number[]
  /** 锁定项右侧标签，默认「归属」。 */
  lockedLabel?: string
  disabled?: boolean
  emptyText?: string
}

const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

export function RepoCheckList({
  repos,
  selectedIds,
  onToggle,
  lockedIds = [],
  lockedLabel = '归属',
  disabled = false,
  emptyText = '还没有代码库',
}: RepoCheckListProps) {
  const [query, setQuery] = useState('')

  const items = useMemo(() => {
    const matched = repos.filter((repo) => repoMatchesQuery(repo, query))
    const byName = [...matched].sort((a, b) => nameCollator.compare(a.name, b.name) || a.id - b.id)
    const locked = new Set(lockedIds)
    const selected = new Set(selectedIds)
    const lockedItems = byName.filter((repo) => locked.has(repo.id))
    const selectedItems = byName.filter((repo) => !locked.has(repo.id) && selected.has(repo.id))
    const rest = byName.filter((repo) => !locked.has(repo.id) && !selected.has(repo.id))
    return [...lockedItems, ...selectedItems, ...rest]
  }, [repos, query, lockedIds, selectedIds])

  return (
    <div>
      <div className="relative mb-2">
        <Search
          size={16}
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索代码库"
          aria-label="搜索代码库"
          disabled={disabled}
          className="h-10 w-full rounded-lg border border-input bg-background pl-9 pr-9 text-[15px] outline-none focus:border-primary disabled:opacity-50"
        />
        {query !== '' && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => setQuery('')}
            className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground active:bg-muted"
          >
            <X size={15} />
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <p className="px-1 py-6 text-center text-sm text-muted-foreground">
          {query.trim() ? '没有找到匹配的代码库' : emptyText}
        </p>
      ) : (
        <div className="max-h-[45vh] overflow-y-auto rounded-xl border border-border">
          {items.map((repo, index) => {
            const locked = lockedIds.includes(repo.id)
            const checked = locked || selectedIds.includes(repo.id)
            return (
              <button
                type="button"
                key={repo.id}
                disabled={disabled || locked}
                onClick={() => onToggle(repo.id)}
                aria-pressed={checked}
                className={cn(
                  'flex w-full items-center gap-3 px-3 py-3 text-left transition-colors',
                  index === 0 ? '' : 'border-t border-border',
                  !disabled && !locked && 'active:bg-muted/50',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'flex h-5 w-5 shrink-0 items-center justify-center rounded border',
                    checked
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-muted-foreground',
                  )}
                >
                  {checked && <Check size={14} className="stroke-[3]" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] text-foreground">{repo.name}</span>
                  <span className="block truncate text-[13px] text-muted-foreground">
                    {repoSourceLabel(repo)}
                  </span>
                </span>
                {locked && (
                  <span className="shrink-0 text-[13px] text-muted-foreground">{lockedLabel}</span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
