/**
 * RepoPickerSheet — 代码库单选底部弹层（列表页/建任务/换库/凭证归属/@代码库共用）。
 *
 * 规则：候选是全量代码库 → 搜索框常显（右侧清空 ✕、不自动聚焦、不弹输入法）；
 * 置顶优先 → 名称；点行即选并关闭；无关闭按钮（下拉/点背景关闭）。
 * showCurrent=true 时把当前项置灰并标「当前」；false 时只置灰（@代码库）。
 */

import { Search, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  type RepoListItem,
  repoMatchesQuery,
  repoSourceLabel,
  sortReposByPinned,
} from '@/lib/repo-source.js'
import { cn } from '@/lib/utils'

interface RepoPickerSheetProps {
  visible: boolean
  title: string
  repos: RepoListItem[]
  /** 置灰项（通常是当前项）；showCurrent 决定是否标「当前」。 */
  disabledId?: number | null
  showCurrent?: boolean
  onSelect: (repoId: number) => void
  onClose: () => void
  /** 副行内容：'source' = 完整地址（默认），'description' = 描述（@代码库沿用现状）。 */
  subtitle?: 'source' | 'description'
  /** 无匹配且搜索为空时的空态文案；默认「暂无代码库」。 */
  emptyText?: string
  onEmptyAction?: ReactNode
}

export function RepoPickerSheet({
  visible,
  title,
  repos,
  disabledId,
  showCurrent = false,
  onSelect,
  onClose,
  subtitle = 'source',
  emptyText = '暂无代码库',
  onEmptyAction,
}: RepoPickerSheetProps) {
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!visible) return
    setQuery('')
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = ''
    }
  }, [visible])

  const items = useMemo(() => {
    const matched = repos.filter((repo) => repoMatchesQuery(repo, query) || repo.id === disabledId)
    return sortReposByPinned(matched)
  }, [repos, query, disabledId])

  const handlePick = (repoId: number) => {
    if (repoId === disabledId) return
    onSelect(repoId)
    onClose()
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className={cn(
        'pointer-events-auto fixed inset-0 z-[60] transition-colors duration-200',
        visible ? 'visible bg-black/40' : 'invisible bg-black/0',
      )}
      onClick={onClose}
    >
      <div
        className={cn(
          'absolute bottom-0 left-0 right-0 flex max-h-[75vh] min-h-[40vh] flex-col rounded-t-2xl bg-background transition-transform duration-200',
          visible ? 'translate-y-0' : 'translate-y-full',
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 justify-center pt-2 pb-1">
          <div className="h-1 w-10 rounded-full bg-muted-foreground/30" />
        </div>
        <div className="shrink-0 px-4 py-3">
          <h3 className="text-center text-[17px] font-semibold text-foreground">{title}</h3>
        </div>
        <div className="shrink-0 px-4 pb-2">
          <div className="relative">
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
              className="h-10 w-full rounded-lg border border-input bg-background pl-9 pr-9 text-[15px] outline-none focus:border-primary"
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
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {items.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <p className="text-[15px] text-muted-foreground">
                {query.trim() ? '没有找到匹配的代码库' : emptyText}
              </p>
              {onEmptyAction}
            </div>
          ) : (
            items.map((repo) => {
              const disabled = repo.id === disabledId
              return (
                <button
                  type="button"
                  key={repo.id}
                  aria-label={repo.name}
                  onClick={() => handlePick(repo.id)}
                  disabled={disabled}
                  className={cn(
                    'flex w-full items-center gap-3 px-4 text-left transition-colors',
                    disabled ? 'opacity-40' : 'active:bg-muted',
                  )}
                >
                  <div className="flex min-h-[56px] min-w-0 flex-1 items-center gap-3 border-b border-border py-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[17px] text-foreground">{repo.name}</div>
                      <div className="mt-0.5 truncate text-[13px] leading-[18px] text-muted-foreground">
                        {subtitle === 'description'
                          ? repo.description || '暂无描述'
                          : repoSourceLabel(repo)}
                      </div>
                    </div>
                    {disabled && showCurrent && (
                      <span className="shrink-0 text-[13px] text-muted-foreground">当前</span>
                    )}
                  </div>
                </button>
              )
            })
          )}
        </div>
        <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }} />
      </div>
    </div>,
    document.body,
  )
}
