/**
 * RepoCredentialList — 代码库的凭证列表
 *
 * 凭证归属由所属代码库决定，因此凭证管理收进代码库：代码库卡片上的「凭证」入口
 * 落到这里，只列归属本代码库的凭证。每行是普通列表行，点整行进凭证编辑页操作；
 * 已开启「任务启动时自动带上」的凭证用标签标出。全量凭证列表与独立入口已移除。
 */

import { ChevronRight, Key, Plus } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useRepoStore } from '@/services/repo-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useRepoOwnedCredentials } from '../use-repo-credentials'

export function RepoCredentialList() {
  const { repoId: repoIdParam } = useParams<{ repoId?: string }>()
  const repoId = parsePositiveIdParam(repoIdParam)
  const navigate = useNavigate()
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const repo = repos.find((item) => item.id === repoId)
  const { owned, loading, error, reload } = useRepoOwnedCredentials(repoId)

  useEffect(() => {
    void fetchRepos()
  }, [fetchRepos])

  if (repoId === undefined) {
    return (
      <PageLayout>
        <PageHeader title="凭证" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p className="text-sm text-muted-foreground">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回代码库列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title="凭证"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建凭证"
            onClick={() => navigate(`/repos/${repoId}/credentials/create`)}
          >
            <Plus size={20} />
          </Button>
        }
      />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {repo && <p className="px-4 pt-3 text-xs text-muted-foreground">代码库：{repo.name}</p>}

        {loading && owned.length === 0 ? (
          <div className="mt-2">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                <div className="h-10 w-10 shrink-0 rounded-lg bg-muted" />
                <div className="flex-1 py-0.5">
                  <div className="h-4 w-24 rounded bg-muted" />
                  <div className="mt-1.5 h-3 w-32 rounded bg-muted" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => void reload()}>
              重试
            </Button>
          </div>
        ) : owned.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Key size={32} />
            </div>
            <p className="text-sm">该代码库还没有凭证</p>
            <Button
              variant="primary"
              size="default"
              onClick={() => navigate(`/repos/${repoId}/credentials/create`)}
            >
              新建凭证
            </Button>
          </div>
        ) : (
          <div className="mt-2 animate-page-enter">
            {owned.map((credential) => (
              <button
                type="button"
                key={credential.id}
                onClick={() => navigate(`/credentials/${credential.id}/edit`)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
              >
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent">
                  <Key size={18} className="text-accent-foreground" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[17px] font-medium text-foreground">
                    {credential.name}
                  </div>
                  {credential.description && (
                    <div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                      {credential.description}
                    </div>
                  )}
                </div>
                {credential.autoMaterialize && (
                  <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[11px] text-accent-foreground">
                    自动带上
                  </span>
                )}
                <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        )}

        {owned.length > 0 && (
          <p className="px-4 py-4 text-center text-xs text-muted-foreground">
            标记「自动带上」的凭证，会在该代码库的任务启动时自动带上；进凭证详情可修改。
          </p>
        )}
      </div>
    </PageLayout>
  )
}
