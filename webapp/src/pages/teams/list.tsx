import { ChevronRight, Plus, Users } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useTeamStore } from '@/services/team-store'

export function TeamsList() {
  const navigate = useNavigate()
  const teams = useTeamStore((state) => state.teams)
  const loading = useTeamStore((state) => state.loading)
  const error = useTeamStore((state) => state.error)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)

  useEffect(() => {
    void fetchTeams()
  }, [fetchTeams])

  return (
    <PageLayout>
      <PageHeader
        title="团队"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="ghost"
            size="icon"
            aria-label="创建团队"
            onClick={() => navigate('/teams/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <div className="px-4 py-3">
        {error ? <p className="mb-3 text-sm text-destructive">{error}</p> : null}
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
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-background">
            {teams.map((team, index) => (
              <button
                type="button"
                key={team.id}
                onClick={() => navigate(`/teams/${team.id}`)}
                className={`flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/50 ${
                  index === 0 ? '' : 'border-t border-border'
                }`}
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Users size={18} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[16px] font-medium text-foreground">
                    {team.name}
                  </span>
                  <span className="block truncate text-[13px] text-muted-foreground">
                    {team.repoCount} 个代码库 · {team.openTaskCount} 个进行中
                    {team.canGovern ? ' · 我负责' : ''}
                  </span>
                </span>
                <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
