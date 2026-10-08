import { Check, Search, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { type DateRange, DayPicker } from 'react-day-picker'
import { zhCN } from 'react-day-picker/locale'
import { Button } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { repoMatchesQuery, repoSourceLabel } from '@/lib/repo-source'
import {
  ALL_TIME_FILTER,
  customTimeFilter,
  presetTimeFilter,
  type SearchTimeFilter,
} from '@/lib/search-time-filter'
import type { CollectionConfig } from '@/services/collection-store'
import type { RepoConfig } from '@/services/repo-store'

interface SearchScopeDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  collections: CollectionConfig[]
  repos: RepoConfig[]
  repoIds: number[]
  scopeLabel: string
  timeFilter: SearchTimeFilter
  onApply: (repoIds: number[], scopeLabel: string, timeFilter: SearchTimeFilter) => void
}

type ScopeMode = 'collection' | 'repositories'

function collectionRepoIds(collection: CollectionConfig, allRepoIds: number[]): number[] {
  return collection.repoIds.length === 0 ? allRepoIds : collection.repoIds
}

function sameIds(first: number[], second: number[]): boolean {
  if (first.length !== second.length) return false
  const values = new Set(first)
  return second.every((id) => values.has(id))
}

export function SearchScopeDrawer({
  open,
  onOpenChange,
  collections,
  repos,
  repoIds,
  scopeLabel,
  timeFilter,
  onApply,
}: SearchScopeDrawerProps) {
  const allRepoIds = useMemo(() => repos.map((repo) => repo.id), [repos])
  const [scopeMode, setScopeMode] = useState<ScopeMode>('collection')
  const [selectedCollectionId, setSelectedCollectionId] = useState<number | null>(null)
  const [selectedRepoIds, setSelectedRepoIds] = useState<number[]>(repoIds)
  const [draftTimeKind, setDraftTimeKind] = useState<SearchTimeFilter['kind']>('all')
  const [customRange, setCustomRange] = useState<DateRange | undefined>()
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!open) return
    const collection = collections.find(
      (item) => item.name === scopeLabel && sameIds(collectionRepoIds(item, allRepoIds), repoIds),
    )
    setScopeMode(collection ? 'collection' : 'repositories')
    setSelectedCollectionId(collection?.id ?? null)
    setSelectedRepoIds(repoIds)
    setDraftTimeKind(timeFilter.kind)
    setQuery('')
    setCustomRange(
      timeFilter.kind === 'custom'
        ? { from: new Date(timeFilter.createdAtFrom), to: new Date(timeFilter.createdAtTo) }
        : undefined,
    )
  }, [allRepoIds, collections, open, repoIds, scopeLabel, timeFilter])

  function chooseCollection(collection: CollectionConfig) {
    setSelectedCollectionId(collection.id)
    setSelectedRepoIds(collectionRepoIds(collection, allRepoIds))
  }

  function toggleRepo(repoId: number) {
    setSelectedRepoIds((current) =>
      current.includes(repoId) ? current.filter((id) => id !== repoId) : [...current, repoId],
    )
  }

  function chooseDay(day: Date) {
    if (!customRange?.from || customRange.to) {
      setCustomRange({ from: day })
      return
    }
    setCustomRange(
      day.getTime() < customRange.from.getTime()
        ? { from: day, to: customRange.from }
        : { from: customRange.from, to: day },
    )
  }

  function apply() {
    if (selectedRepoIds.length === 0) return
    const collection = collections.find((item) => item.id === selectedCollectionId)
    const label =
      scopeMode === 'collection' && collection
        ? collection.name
        : `${selectedRepoIds.length} 个代码库`
    let appliedTime = ALL_TIME_FILTER
    if (draftTimeKind === 'last7' || draftTimeKind === 'last30')
      appliedTime = presetTimeFilter(draftTimeKind)
    if (draftTimeKind === 'custom') {
      if (!customRange?.from || !customRange.to) return
      appliedTime = customTimeFilter(customRange.from, customRange.to)
    }
    onApply(selectedRepoIds, label, appliedTime)
    onOpenChange(false)
  }

  const customIncomplete = draftTimeKind === 'custom' && (!customRange?.from || !customRange.to)

  // 按代码库：全量 + 搜索；已选排在列表顶部
  const visibleRepos = useMemo(() => {
    const matched = repos.filter((repo) => repoMatchesQuery(repo, query))
    const selected = new Set(selectedRepoIds)
    const selectedItems = matched.filter((repo) => selected.has(repo.id))
    const rest = matched.filter((repo) => !selected.has(repo.id))
    return [...selectedItems, ...rest]
  }, [repos, query, selectedRepoIds])

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="pb-3 text-left">
          <DrawerTitle>筛选搜索</DrawerTitle>
          <DrawerDescription className="sr-only">选择搜索范围和内容时间</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto px-4 pb-2">
          <section>
            <h3 className="mb-2 text-sm font-medium text-muted-foreground">搜索范围</h3>
            <div className="mb-3 grid grid-cols-2 rounded-lg bg-muted p-1">
              {(['collection', 'repositories'] as const).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  aria-pressed={scopeMode === mode}
                  onClick={() => setScopeMode(mode)}
                  className={`rounded-md py-2 text-sm font-medium ${
                    scopeMode === mode
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground'
                  }`}
                >
                  {mode === 'collection' ? '按清单' : '按代码库'}
                </button>
              ))}
            </div>

            {scopeMode === 'repositories' && (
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
            )}

            <div className="max-h-[38vh] overflow-y-auto rounded-xl border border-border">
              {scopeMode === 'collection' ? (
                collections.map((collection, index) => {
                  const selected = selectedCollectionId === collection.id
                  return (
                    <button
                      type="button"
                      key={collection.id}
                      aria-pressed={selected}
                      onClick={() => chooseCollection(collection)}
                      className={`flex w-full items-center gap-3 px-3 py-3 text-left active:bg-muted/50 ${
                        index === 0 ? '' : 'border-t border-border'
                      }`}
                    >
                      <span className="min-w-0 flex-1 text-scroll text-[15px]">
                        {collection.name}
                      </span>
                      {selected && <Check size={18} className="shrink-0 text-primary" />}
                    </button>
                  )
                })
              ) : visibleRepos.length === 0 ? (
                <p className="px-3 py-8 text-center text-sm text-muted-foreground">
                  没有找到匹配的代码库
                </p>
              ) : (
                visibleRepos.map((repo, index) => {
                  const selected = selectedRepoIds.includes(repo.id)
                  return (
                    <button
                      type="button"
                      key={repo.id}
                      aria-pressed={selected}
                      onClick={() => toggleRepo(repo.id)}
                      className={`flex w-full items-center gap-3 px-3 py-3 text-left active:bg-muted/50 ${
                        index === 0 ? '' : 'border-t border-border'
                      }`}
                    >
                      <span
                        aria-hidden
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border border-primary ${
                          selected ? 'bg-primary text-primary-foreground' : ''
                        }`}
                      >
                        {selected && <Check size={14} className="stroke-[3]" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-scroll text-[15px]">{repo.name}</span>
                        <span className="block truncate text-[13px] text-muted-foreground">
                          {repoSourceLabel(repo)}
                        </span>
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </section>

          <section className="mt-5">
            <h3 className="mb-2 text-sm font-medium text-muted-foreground">内容时间</h3>
            <div className="grid grid-cols-4 gap-2">
              {(
                [
                  ['all', '不限'],
                  ['last7', '近 7 天'],
                  ['last30', '近 30 天'],
                  ['custom', '自定义'],
                ] as const
              ).map(([kind, label]) => (
                <button
                  type="button"
                  key={kind}
                  aria-pressed={draftTimeKind === kind}
                  onClick={() => setDraftTimeKind(kind)}
                  className={`rounded-lg border px-1 py-2 text-sm ${
                    draftTimeKind === kind
                      ? 'border-primary bg-primary/10 font-medium text-primary'
                      : 'border-border text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {draftTimeKind === 'custom' && (
              <div className="search-range-calendar mt-3 rounded-xl border border-border p-2">
                <p className="px-2 pb-1 text-center text-sm text-muted-foreground">
                  {!customRange?.from
                    ? '选择开始日期'
                    : customRange.to
                      ? customTimeFilter(customRange.from, customRange.to).label
                      : '选择结束日期'}
                </p>
                <DayPicker
                  mode="range"
                  locale={zhCN}
                  weekStartsOn={1}
                  selected={customRange}
                  onDayClick={chooseDay}
                />
              </div>
            )}
          </section>
        </div>

        <DrawerFooter>
          {selectedRepoIds.length === 0 && (
            <p className="text-center text-sm text-destructive">至少选择一个代码库</p>
          )}
          <Button
            size="lg"
            onClick={apply}
            disabled={selectedRepoIds.length === 0 || customIncomplete}
          >
            应用筛选
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
