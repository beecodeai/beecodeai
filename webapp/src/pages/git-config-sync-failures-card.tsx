import { ChevronRight, GitBranch, Loader2, RefreshCw, Users } from 'lucide-react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { useGitConfigStore } from '@/services/git-config-store'

/**
 * Git 配置页「同步失败」卡（仅超管）。
 *
 * 只在超管页面出现；读取失败是独立状态，不把整页打成错误。
 * repo 分三种动作：可用 / 创建失败可重试；Gitea 仓库不可用只能去详情处理
 * （missing 需要二次确认重建，state invalid 需要先修 Gitea）。
 */
export function GitConfigSyncFailuresCard() {
  const navigate = useNavigate()
  const failures = useGitConfigStore((state) => state.failures)
  const error = useGitConfigStore((state) => state.failuresError)
  const retrying = useGitConfigStore((state) => state.failureRetrying)
  const loadFailures = useGitConfigStore((state) => state.loadFailures)
  const retryFailure = useGitConfigStore((state) => state.retryFailure)

  async function retry(kind: 'repo' | 'team', id: number): Promise<void> {
    try {
      const result = await retryFailure(kind, id)
      if (result.ok) toast.success('已重新同步')
      else toast.error('同步失败：' + (result.error ?? '请稍后重试'))
    } catch (cause) {
      toast.error(errorText(cause))
    }
  }

  const empty = failures !== null && failures.repos.length === 0 && failures.teams.length === 0

  return (
    <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
      <div className="flex items-center gap-2 px-4 pb-2 pt-4">
        <RefreshCw size={18} className="text-muted-foreground" />
        <h2 className="font-semibold">同步失败</h2>
      </div>
      <p className="px-4 pb-3 text-sm leading-5 text-muted-foreground">
        Gitea 同步失败时会在这里列出，可重试或到详情处理。
      </p>
      {failures !== null && error ? (
        <p className="px-4 pb-3 text-[13px] leading-5 text-destructive">{error}</p>
      ) : null}

      {failures === null && error ? (
        <div className="border-t border-border p-4">
          <p className="text-sm leading-5 text-destructive">{error}</p>
          <Button className="mt-3 w-full" variant="outline" onClick={() => void loadFailures()}>
            重试
          </Button>
        </div>
      ) : failures === null ? (
        <div className="flex items-center gap-2 border-t border-border px-4 py-4 text-sm text-muted-foreground">
          <Loader2 size={14} className="animate-spin" />
          正在读取…
        </div>
      ) : empty ? (
        <div className="border-t border-border px-4 py-8 text-center">
          <p className="text-[15px] font-medium">没有同步失败的代码库或团队</p>
          <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
            同步失败时会在这里列出，可重试或到详情处理。
          </p>
        </div>
      ) : (
        <div className="divide-y divide-border border-t border-border">
          {failures.repos.map((repo) => {
            const unavailable = repo.giteaRepoName !== null && repo.gitUrl === null
            const key = 'repo:' + repo.id
            return (
              <div key={key} className="px-4 py-3">
                <div className="flex items-start gap-2">
                  <GitBranch size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      className="block max-w-full truncate text-left text-[15px] font-medium"
                      onClick={() => navigate('/repos/' + repo.id)}
                    >
                      代码库「{repo.name}」
                    </button>
                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                      {repo.teamName} ·{' '}
                      {unavailable ? 'Gitea 仓库不可用' : repo.gitUrl ? '代码库可用' : '创建未完成'}
                    </p>
                    <p
                      className={cn(
                        'mt-1 text-[13px] leading-5',
                        // 可用但同步失败用琥珀色；创建失败 / 仓库不可用是红色。
                        repo.gitUrl && !unavailable ? 'text-amber-700' : 'text-destructive',
                      )}
                    >
                      {repo.error}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    disabled={retrying === key}
                    onClick={() => {
                      if (unavailable) navigate('/repos/' + repo.id)
                      else void retry('repo', repo.id)
                    }}
                  >
                    {retrying === key ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : unavailable ? (
                      '去详情处理'
                    ) : (
                      '重试'
                    )}
                  </Button>
                </div>
              </div>
            )
          })}
          {failures.teams.map((team) => {
            const key = 'team:' + team.id
            return (
              <div key={key} className="px-4 py-3">
                <div className="flex items-start gap-2">
                  <Users size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    {team.deleted ? (
                      <p className="truncate text-[15px] font-medium">
                        团队「{team.name}」
                        <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 align-middle text-[11px] font-normal text-muted-foreground">
                          已删除
                        </span>
                      </p>
                    ) : (
                      <button
                        type="button"
                        className="flex max-w-full items-center gap-1 text-left text-[15px] font-medium"
                        onClick={() => navigate('/teams/' + team.id + '/members')}
                      >
                        <span className="truncate">团队「{team.name}」</span>
                        <ChevronRight size={14} className="shrink-0 text-muted-foreground" />
                      </button>
                    )}
                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                      {team.deleted
                        ? 'Gitea 同步未完成（可能仍有访问）'
                        : '团队 Gitea 访问同步失败'}
                    </p>
                    <p className="mt-1 text-[13px] leading-5 text-destructive">
                      {team.error ?? '同步未完成'}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    disabled={retrying === key}
                    onClick={() => void retry('team', team.id)}
                  >
                    {retrying === key ? <Loader2 size={14} className="animate-spin" /> : '重试'}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
