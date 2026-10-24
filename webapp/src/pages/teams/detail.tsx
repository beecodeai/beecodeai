import { Brain, ChevronRight, FolderGit2, Loader2, Settings, Trash2, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { TeamResponse } from '@/lib/schemas/teams-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'

export function TeamDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = Number(idParam)
  const navigate = useNavigate()
  const [team, setTeam] = useState<TeamResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const removeTeam = useTeamStore((state) => state.removeTeam)

  useEffect(() => {
    const client = getClient()
    if (!client || !Number.isFinite(id)) return
    let cancelled = false
    setLoading(true)
    void client.team
      .get({ id })
      .then((response) => {
        if (!cancelled) setTeam(response)
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    void fetchRepos()
    return () => {
      cancelled = true
    }
  }, [id, fetchRepos])

  const teamRepos = repos.filter((repo) => repo.teamId === id)
  // 有库或任务时服务端会拒绝删除；入口直接禁用并说明原因，避免用户点下去才看到错误
  const deleteBlocked = team !== null && (team.repoCount > 0 || team.taskCount > 0)
  const deleteBlockedReason = team
    ? [
        team.repoCount > 0 ? `${team.repoCount} 个代码库` : '',
        team.taskCount > 0 ? `${team.taskCount} 个任务` : '',
      ]
        .filter(Boolean)
        .join('、')
    : ''

  async function remove() {
    if (!team || deleting) return
    if (!window.confirm(`确定删除团队「${team.name}」吗？团队下有代码库或任务时不能删除。`)) return
    setDeleting(true)
    setError('')
    try {
      await removeTeam(id)
      navigate('/teams', { replace: true })
    } catch (cause) {
      setError(errorText(cause))
      setDeleting(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader
        title={team?.name ?? '团队'}
        backButton="/teams"
        rightAction={
          team?.canGovern ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="编辑团队"
              onClick={() => navigate(`/teams/${id}/edit`)}
            >
              <Settings size={20} />
            </Button>
          ) : undefined
        }
      />
      <div className="px-4 py-3">
        {loading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="animate-spin text-muted-foreground" />
          </div>
        ) : !team ? (
          <p className="py-16 text-center text-sm text-muted-foreground">{error || '团队不存在'}</p>
        ) : (
          <div className="space-y-4">
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
            <div className="rounded-xl border border-border bg-background p-4">
              <p className="text-[15px] text-foreground">{team.description ?? '暂无描述'}</p>
              <div className="mt-3 grid grid-cols-3 gap-3 text-center">
                {[
                  ['代码库', team.repoCount],
                  ['进行中', team.openTaskCount],
                  ['成员', team.memberCount],
                ].map(([label, value]) => (
                  <div key={label}>
                    <div className="text-[18px] font-semibold text-foreground">{value}</div>
                    <div className="text-[12px] text-muted-foreground">{label}</div>
                  </div>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={() => navigate(`/teams/${id}/members`)}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-background px-4 py-3 text-left"
            >
              <Users size={18} className="text-muted-foreground" />
              <span className="flex-1 text-[15px] text-foreground">团队成员与智能体</span>
              <ChevronRight size={18} className="text-muted-foreground" />
            </button>

            <button
              type="button"
              onClick={() => navigate(`/teams/${id}/memories`)}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-background px-4 py-3 text-left"
            >
              <Brain size={18} className="text-muted-foreground" />
              <span className="flex-1 text-[15px] text-foreground">团队记忆</span>
              <span className="text-sm tabular-nums text-muted-foreground">{team.memoryCount}</span>
              <ChevronRight size={18} className="text-muted-foreground" />
            </button>

            <div className="rounded-xl border border-border bg-background">
              <div className="flex items-center justify-between px-4 py-3">
                <span className="flex items-center gap-2 text-[15px] font-medium text-foreground">
                  <FolderGit2 size={17} className="text-muted-foreground" />
                  代码库
                </span>
                {team.canGovern ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => navigate(`/repos/create?team=${id}`)}
                  >
                    添加
                  </Button>
                ) : null}
              </div>
              {teamRepos.length === 0 ? (
                <p className="px-4 pb-4 text-sm text-muted-foreground">
                  这个团队还没有代码库；纯业务团队可以不加代码库。
                </p>
              ) : (
                teamRepos.map((repo, index) => (
                  <button
                    type="button"
                    key={repo.id}
                    onClick={() => navigate(`/repos/${repo.id}`)}
                    className={`flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/50 ${
                      index === 0 ? 'border-t border-border' : 'border-t border-border'
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] text-foreground">
                        {repo.name}
                      </span>
                      <span className="block truncate text-[12px] text-muted-foreground">
                        {repo.repoType === 'git' ? repo.branch : repo.repoType}
                      </span>
                    </span>
                    <ChevronRight size={17} className="text-muted-foreground" />
                  </button>
                ))
              )}
            </div>

            {team.canGovern ? (
              <div className="space-y-2">
                <Button
                  variant="outline"
                  className="w-full text-destructive"
                  disabled={deleting || deleteBlocked}
                  onClick={() => void remove()}
                >
                  <Trash2 size={16} className="mr-2" />
                  {deleting ? '删除中…' : '删除团队'}
                </Button>
                {deleteBlocked ? (
                  <p className="text-center text-[12px] text-muted-foreground">
                    仍有 {deleteBlockedReason}，不能删除
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
