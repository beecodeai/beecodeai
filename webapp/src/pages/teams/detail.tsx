import {
  Brain,
  ChevronRight,
  FolderGit2,
  Loader2,
  MoreHorizontal,
  Plus,
  Trash2,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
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
  const [menuOpen, setMenuOpen] = useState(false)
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
  // 删除用 taskCount（含已关闭）；只看 openTaskCount 会让「0 未关闭、N 已关闭」的团队看起来可删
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
      setMenuOpen(false)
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
              aria-label="团队操作"
              onClick={() => setMenuOpen(true)}
            >
              <MoreHorizontal size={20} />
            </Button>
          ) : undefined
        }
      />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="animate-spin text-muted-foreground" />
          </div>
        ) : !team ? (
          <p className="py-16 text-center text-sm text-muted-foreground">{error || '团队不存在'}</p>
        ) : (
          <div>
            {error ? <p className="px-4 pt-3 text-sm text-destructive">{error}</p> : null}
            <div className="px-4 pb-3 pt-4">
              <p className="text-[15px] text-foreground">{team.description ?? '暂无描述'}</p>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {team.repoCount} 个代码库 · {team.memberCount} 位成员 · {team.openTaskCount}{' '}
                个未关闭任务
              </p>
            </div>

            <div className="divide-y divide-border border-t border-border">
              <button
                type="button"
                onClick={() => navigate(`/teams/${id}/members`)}
                className="flex w-full items-center gap-3 px-4 py-[15px] text-left transition-colors active:bg-muted/50"
              >
                <Users size={20} className="shrink-0 text-muted-foreground" />
                <span className="flex-1 text-[17px] font-semibold leading-6 text-foreground">
                  团队成员与智能体
                </span>
                <span className="shrink-0 text-[13px] text-muted-foreground">
                  {team.memberCount} 位成员 · {team.agents.length} 个智能体
                </span>
                <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
              </button>
              <button
                type="button"
                onClick={() => navigate(`/teams/${id}/memories`)}
                className="flex w-full items-center gap-3 px-4 py-[15px] text-left transition-colors active:bg-muted/50"
              >
                <Brain size={20} className="shrink-0 text-muted-foreground" />
                <span className="flex-1 text-[17px] font-semibold leading-6 text-foreground">
                  团队记忆
                </span>
                <span className="shrink-0 text-[13px] tabular-nums text-muted-foreground">
                  {team.memoryCount} 条记忆
                </span>
                <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
              </button>
            </div>

            <div className="flex items-center justify-between px-4 pb-1 pt-5">
              <span className="text-xs font-medium text-muted-foreground">代码库</span>
              {team.canGovern ? (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="添加代码库"
                  onClick={() => navigate(`/repos/create?team=${id}`)}
                >
                  <Plus size={16} />
                  添加
                </Button>
              ) : null}
            </div>
            {teamRepos.length === 0 ? (
              <p className="px-4 py-4 text-sm text-muted-foreground">
                这个团队还没有代码库；纯业务团队可以不加代码库。
              </p>
            ) : (
              <div className="divide-y divide-border">
                {teamRepos.map((repo) => (
                  <button
                    type="button"
                    key={repo.id}
                    onClick={() => navigate(`/repos/${repo.id}`)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
                  >
                    <FolderGit2 size={18} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[17px] leading-6 text-foreground">
                        {repo.name}
                      </span>
                      <span className="block truncate text-[13px] leading-[19px] text-muted-foreground">
                        {repo.repoType === 'git' ? repo.branch : repo.repoType}
                      </span>
                    </span>
                    <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
                  </button>
                ))}
              </div>
            )}

            <div className="px-4 py-6">
              <Button
                variant="primary"
                size="lg"
                className="w-full"
                disabled={team.repoCount === 0}
                onClick={() => navigate(`/home/tasks/create?team=${id}`)}
              >
                新建任务
              </Button>
              {team.repoCount === 0 ? (
                <p className="mt-2 text-center text-[12px] text-muted-foreground">
                  团队还没有代码库
                </p>
              ) : null}
            </div>
          </div>
        )}
      </div>

      <Drawer open={menuOpen} onOpenChange={setMenuOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>团队操作</DrawerTitle>
            <DrawerDescription className="sr-only">编辑或删除团队</DrawerDescription>
          </DrawerHeader>
          <div className="space-y-2 px-4 pb-4">
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => {
                setMenuOpen(false)
                navigate(`/teams/${id}/edit`)
              }}
            >
              编辑团队信息
            </Button>
            <Button
              variant="outline"
              className="w-full justify-start text-destructive"
              disabled={deleting || deleteBlocked}
              onClick={() => void remove()}
            >
              <Trash2 size={16} className="mr-2" />
              {deleting ? '删除中…' : '删除团队'}
            </Button>
            {deleteBlocked ? (
              <p className="px-1 text-[12px] text-muted-foreground">
                仍有 {deleteBlockedReason}，不能删除
              </p>
            ) : null}
          </div>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
