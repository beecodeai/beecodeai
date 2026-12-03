/**
 * Repo List Page — 代码库列表（按团队分组可折叠的紧凑行）
 *
 * 置顶项排最前（图钉跟在库名后），其余按名称；行 = 名称 + 完整 Git 地址；
 * 点整行进详情。按团队分组，分组可折叠；搜索就地过滤
 * （命中分组强制展开，不自动聚焦）。
 */

import { Code, Pin, Plus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { CollapsibleGroup } from '@/components/collapsible-group'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { RepoTypeIcon, TYPE_ICON_COLOR } from '@/components/repo-type-icon'
import { SearchInput } from '@/components/search-input'
import { Button } from '@/components/ui'
import { repoMatchesQuery, repoSourceLabel, sortReposByPinned } from '@/lib/repo-source'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'

export function ReposList() {
  const navigate = useNavigate()
  const { repos, loading, error, fetchRepos } = useRepoStore()
  const teams = useTeamStore((state) => state.teams)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const [query, setQuery] = useState('')

  useEffect(() => {
    fetchRepos()
    void fetchTeams()
  }, [fetchRepos, fetchTeams])

  const searching = query.trim() !== ''
  const items = useMemo(
    () => sortReposByPinned(repos).filter((repo) => repoMatchesQuery(repo, query)),
    [repos, query],
  )
  const groups = useMemo(() => {
    const byTeam = new Map<number, typeof items>()
    for (const repo of items) {
      const list = byTeam.get(repo.teamId) ?? []
      list.push(repo)
      byTeam.set(repo.teamId, list)
    }
    const known = teams.map((team) => ({
      id: team.id,
      name: team.name,
      items: byTeam.get(team.id) ?? [],
    }))
    const unknown = [...byTeam.entries()]
      .filter(([teamId]) => !teams.some((team) => team.id === teamId))
      .map(([teamId, list]) => ({ id: teamId, name: '未知团队', items: list }))
    return [...known, ...unknown].filter((group) => group.items.length > 0)
  }, [items, teams])

  return (
    <PageLayout>
      <PageHeader
        title="代码库"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建代码库"
            onClick={() => navigate('/repos/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      <div className="shrink-0 bg-background px-3 py-2">
        <SearchInput value={query} onChange={setQuery} placeholder="搜索代码库" />
      </div>

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && repos.length === 0 ? (
          <div className="space-y-2 px-3 py-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-background" />
            ))}
          </div>
        ) : error ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchRepos()}>
              重试
            </Button>
          </div>
        ) : items.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-background">
              <Code size={32} />
            </div>
            <p className="text-sm">{query.trim() ? '没有找到匹配的代码库' : '还没有代码库'}</p>
            {!query.trim() && (
              <Button variant="primary" size="sm" onClick={() => navigate('/repos/create')}>
                创建代码库
              </Button>
            )}
          </div>
        ) : (
          <div className="animate-page-enter">
            {groups.map((group) => (
              <CollapsibleGroup
                key={group.id}
                title={group.name}
                count={group.items.length}
                defaultOpen
                forceExpanded={searching}
              >
                <div className="divide-y divide-border">
                  {group.items.map((repo) => (
                    <button
                      type="button"
                      key={repo.id}
                      onClick={() => navigate(`/repos/${repo.id}`)}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
                    >
                      <span className="shrink-0" style={{ color: TYPE_ICON_COLOR[repo.repoType] }}>
                        <RepoTypeIcon type={repo.repoType} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="text-scroll text-[17px] font-medium text-foreground">
                            {repo.name}
                          </span>
                          {repo.pinnedAt !== null && (
                            <Pin
                              size={13}
                              aria-label="已置顶"
                              className="shrink-0 fill-current text-primary"
                            />
                          )}
                          {repo.archivedAt !== null && (
                            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
                              已归档
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 block truncate text-[13px] leading-[18px] text-muted-foreground">
                          {repoSourceLabel(repo)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </CollapsibleGroup>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
