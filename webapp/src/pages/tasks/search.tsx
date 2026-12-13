import { ArrowLeft, ChevronDown, Loader2, Search, SearchX } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { SearchResultCard } from '@/components/tasks/search-result-card'
import { SearchScopeDrawer } from '@/components/tasks/search-scope-drawer'
import { Button, Input } from '@/components/ui'
import { useSearchStore } from '@/services/search-store'
import { DEFAULT_TEAM_ID, useTeamStore } from '@/services/team-store'
import { searchItemHref } from './task-focus'

export function TaskSearch() {
  const navigate = useNavigate()
  const listRef = useRef<HTMLDivElement>(null)
  const restoredScrollTopRef = useRef(useSearchStore.getState().scrollTop)
  const [scopeOpen, setScopeOpen] = useState(false)
  const teams = useTeamStore((state) => state.teams)
  const activeTeamId = useTeamStore((state) => state.activeTeamId)
  const search = useSearchStore()

  const initialScope = useMemo(() => {
    const team = teams.find((item) => item.id === activeTeamId)
    const allTeamIds = teams.map((item) => item.id)
    return {
      teamIds: !team || team.id === DEFAULT_TEAM_ID ? allTeamIds : [team.id],
      label: team?.name ?? '全部任务',
    }
  }, [activeTeamId, teams])

  useEffect(() => {
    if (teams.length === 0) return
    search.initializeScope(initialScope.teamIds, initialScope.label)
  }, [initialScope, teams.length, search.initializeScope])

  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = restoredScrollTopRef.current
  }, [])

  async function submit() {
    if (!search.draftQuery.trim() || search.teamIds.length === 0) return
    listRef.current?.scrollTo({ top: 0 })
    await search.submit()
  }

  function searchAllTeams() {
    const allTeamIds = teams.map((team) => team.id)
    void search.applyFilters(allTeamIds, '全部任务', search.timeFilter)
  }

  return (
    <div className="flex h-full flex-col bg-[#f2f3f5]">
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-background px-3 py-2.5">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回任务列表"
          onClick={() => navigate('/home')}
        >
          <ArrowLeft size={20} />
        </Button>
        <button
          type="button"
          onClick={() => setScopeOpen(true)}
          className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 active:bg-muted"
        >
          <span className="min-w-0 text-center">
            <span className="block truncate text-[16px] font-semibold leading-5">
              {search.scopeLabel || initialScope.label}
            </span>
            <span className="block truncate text-xs font-normal leading-4 text-muted-foreground">
              {search.timeFilter.label}
            </span>
          </span>
          <ChevronDown size={17} className="shrink-0 text-muted-foreground" />
        </button>
        <div className="w-11 shrink-0" />
      </header>

      <div className="shrink-0 bg-background px-4 py-3">
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <div className="relative min-w-0 flex-1">
            <Search
              size={18}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              autoFocus
              value={search.draftQuery}
              onChange={(event) => search.setDraftQuery(event.target.value)}
              placeholder="搜索任务和事件"
              enterKeyHint="search"
              className="bg-slate-50 pl-10"
            />
          </div>
          <Button
            type="submit"
            size="lg"
            disabled={!search.draftQuery.trim() || search.teamIds.length === 0 || search.loading}
          >
            搜索
          </Button>
        </form>
      </div>

      <div
        ref={listRef}
        data-testid="task-search-results"
        className="min-h-0 flex-1 overflow-auto"
        onScroll={(event) => search.setScrollTop(event.currentTarget.scrollTop)}
      >
        {search.loading ? (
          <div className="flex items-center justify-center gap-2 py-20 text-sm text-muted-foreground">
            <Loader2 size={18} className="animate-spin" />
            正在搜索
          </div>
        ) : search.error ? (
          <div className="flex flex-col items-center gap-3 px-6 py-20 text-center">
            <SearchX size={36} className="text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">搜索服务暂时不可用</p>
            <Button variant="outline" size="sm" onClick={() => void search.submit()}>
              重试
            </Button>
          </div>
        ) : search.submittedQuery && search.items.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-6 py-20 text-center">
            <SearchX size={36} className="text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">没有找到相关任务</p>
            {search.teamIds.length < teams.length && (
              <Button variant="outline" size="sm" onClick={searchAllTeams}>
                搜索全部任务
              </Button>
            )}
          </div>
        ) : search.items.length > 0 ? (
          <div className="mx-3 my-3 overflow-hidden rounded-2xl bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
            {search.items.map((item, index) => (
              <div
                key={item.task.id}
                className={index === 0 ? undefined : 'border-t border-slate-100'}
              >
                <SearchResultCard
                  item={item}
                  onClick={() =>
                    navigate(searchItemHref(item), { state: { returnTo: '/home/search' } })
                  }
                />
              </div>
            ))}
            {(search.nextOffset !== null || search.loadMoreError) && (
              <div className="border-t border-slate-100 px-4 py-3 text-center">
                {search.loadMoreError && (
                  <p className="mb-2 text-xs text-destructive">加载失败，请重试</p>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={search.loadingMore}
                  onClick={() => void search.loadMore()}
                >
                  {search.loadingMore && <Loader2 size={15} className="mr-1.5 animate-spin" />}
                  {search.loadMoreError ? '重试加载' : '加载更多'}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 px-8 py-20 text-center text-muted-foreground">
            <Search size={38} className="opacity-30" />
            {/* 尾部整体不换行：手机宽度下「任务 ID」不能被拆成两行。文案字符不变。 */}
            <p className="text-sm">
              {'输入关键词，搜索任务标题、描述、事件正文'}
              <span className="whitespace-nowrap">和任务 ID</span>
            </p>
          </div>
        )}
      </div>

      <SearchScopeDrawer
        open={scopeOpen}
        onOpenChange={setScopeOpen}
        teams={teams}
        teamIds={search.teamIds}
        scopeLabel={search.scopeLabel || initialScope.label}
        timeFilter={search.timeFilter}
        onApply={(teamIds, label, timeFilter) =>
          void search.applyFilters(teamIds, label, timeFilter)
        }
      />
    </div>
  )
}
