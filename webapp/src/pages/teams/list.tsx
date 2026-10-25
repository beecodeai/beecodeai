import { ChevronRight, Plus, Search, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts.js'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order.js'
import { useTeamStore } from '@/services/team-store'

export function TeamsList() {
  const navigate = useNavigate()
  const teams = useTeamStore((state) => state.teams)
  const loading = useTeamStore((state) => state.loading)
  const error = useTeamStore((state) => state.error)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const taskCounts = useTeamOpenTaskCounts()
  const [query, setQuery] = useState('')

  useEffect(() => {
    void fetchTeams()
  }, [fetchTeams])

  const keyword = query.trim().toLowerCase()
  const filtered = sortTeamsByOpenTaskCount(
    keyword ? teams.filter((team) => team.name.toLowerCase().includes(keyword)) : teams,
    taskCounts,
  )

  return (
    <PageLayout>
      <PageHeader
        title="团队"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建团队"
            onClick={() => navigate('/teams/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        <div className="px-4 pt-3">
          <div className="relative">
            <Search
              size={16}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索团队"
              className="pl-9"
            />
          </div>
        </div>

        {error ? <p className="px-4 pt-3 text-sm text-destructive">{error}</p> : null}
        {loading && teams.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">加载中…</p>
        ) : teams.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16">
            <Users size={40} className="text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">还没有团队</p>
            <Button variant="outline" size="sm" onClick={() => navigate('/teams/create')}>
              创建团队
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="py-16 text-center text-sm text-muted-foreground">没有匹配的团队</p>
        ) : (
          <div className="mt-2 divide-y divide-border">
            {filtered.map((team) => (
              <button
                type="button"
                key={team.id}
                onClick={() => navigate(`/teams/${team.id}`)}
                className="flex w-full items-center gap-3 px-4 py-[15px] text-left transition-colors active:bg-muted/50"
              >
                <Users size={20} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[17px] font-semibold leading-6 text-foreground">
                    {team.name}
                  </span>
                  <span className="mt-1 block truncate text-[13px] leading-[19px] text-muted-foreground">
                    {team.repoCount} 个代码库 · {taskCounts.get(team.id) ?? 0} 个未关闭任务
                  </span>
                </span>
                <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
              </button>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
