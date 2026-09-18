/**
 * Repo List Page — 代码库列表（卡片）
 *
 * 对齐电脑管理页：卡片承载摘要与操作，凭证入口直接放在卡片上。
 * 凭证归属由所属代码库决定，凭证管理入口随之下沉到每个代码库。
 */

import { Code, FolderOpen, GitBranch, Key, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { RepoType } from '@/lib/schemas/repos-api'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'

const TYPE_ICON_COLOR: Record<RepoType, string> = {
  git: '#4DB6AC',
  local_path: '#FFB74D',
  empty: '#7986CB',
}

function RepoTypeIcon({ type }: { type: RepoType }) {
  if (type === 'git') return <GitBranch size={17} />
  return <FolderOpen size={17} />
}

export function ReposList() {
  const navigate = useNavigate()
  const { repos, loading, error, fetchRepos } = useRepoStore()
  const [credentialCounts, setCredentialCounts] = useState<Record<number, number> | null>(null)

  useEffect(() => {
    fetchRepos()
  }, [fetchRepos])

  useEffect(() => {
    const client = getClient()
    if (!client) return
    let cancelled = false
    client.credential
      .list()
      .then((list) => {
        if (cancelled) return
        const counts: Record<number, number> = {}
        for (const credential of list) {
          if (credential.repoId === null) continue
          counts[credential.repoId] = (counts[credential.repoId] ?? 0) + 1
        }
        setCredentialCounts(counts)
      })
      .catch(() => {
        if (!cancelled) setCredentialCounts(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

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

      <div
        className="flex-1 overflow-auto bg-muted/70"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        {loading && repos.length === 0 ? (
          <div className="space-y-3 px-3 py-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-28 animate-pulse rounded-2xl bg-background" />
            ))}
          </div>
        ) : error ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchRepos()}>
              重试
            </Button>
          </div>
        ) : repos.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-background">
              <Code size={32} />
            </div>
            <p className="text-sm">还没有代码库，点击右上角创建</p>
          </div>
        ) : (
          <div className="animate-page-enter space-y-3 px-3 py-3">
            <p className="px-1 text-sm text-muted-foreground">{repos.length} 个代码库</p>
            {repos.map((repo) => {
              const total = credentialCounts?.[repo.id] ?? 0
              const autoCount = repo.credentialIds.length
              return (
                <article key={repo.id} className="rounded-2xl bg-background p-4">
                  <div className="flex items-start gap-2.5">
                    <span
                      className="mt-0.5 shrink-0"
                      style={{ color: TYPE_ICON_COLOR[repo.repoType] }}
                    >
                      <RepoTypeIcon type={repo.repoType} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-lg font-semibold">{repo.name}</h2>
                      {repo.repoType === 'git' ? (
                        <p className="mt-1 flex items-center gap-1 truncate text-xs text-muted-foreground">
                          <span className="truncate">{repo.gitUrl || '未配置 Git 地址'}</span>
                          <span className="shrink-0">· {repo.branch}</span>
                        </p>
                      ) : repo.repoType === 'local_path' ? (
                        <p className="mt-1 truncate text-xs text-muted-foreground">
                          {repo.localPath || '未配置路径'}
                        </p>
                      ) : null}
                      {credentialCounts !== null && (
                        <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <Key size={12} className="shrink-0" />
                          {total > 0 ? (
                            <span className="truncate">
                              凭证 {total} 个{autoCount > 0 ? ` · ${autoCount} 个自动带上` : ''}
                            </span>
                          ) : (
                            <span>暂无凭证</span>
                          )}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-3 gap-2">
                    <Button
                      variant="outline"
                      size="default"
                      className="h-10 w-full rounded-lg px-3 text-sm font-medium"
                      aria-label={`编辑代码库 ${repo.name}`}
                      onClick={() => navigate(`/repos/${repo.id}`)}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="outline"
                      size="default"
                      className="h-10 w-full rounded-lg border-primary/25 bg-primary/[0.04] px-3 text-sm font-medium text-primary hover:border-primary/40 hover:bg-primary/[0.08] hover:text-primary active:bg-primary/[0.12]"
                      aria-label={`管理成员 ${repo.name}`}
                      onClick={() => navigate(`/repos/${repo.id}/members`)}
                    >
                      成员
                    </Button>
                    <Button
                      variant="outline"
                      size="default"
                      className="h-10 w-full rounded-lg border-primary/25 bg-primary/[0.04] px-3 text-sm font-medium text-primary hover:border-primary/40 hover:bg-primary/[0.08] hover:text-primary active:bg-primary/[0.12]"
                      aria-label={`管理凭证 ${repo.name}`}
                      onClick={() => navigate(`/repos/${repo.id}/credentials`)}
                    >
                      凭证
                    </Button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
