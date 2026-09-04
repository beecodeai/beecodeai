/**
 * Repo List Page — 代码库列表
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧彩色方块图标。
 */

import { ChevronRight, Code, FolderOpen, GitBranch, Plus } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useRepoStore } from '@/services/repo-store'

function folderColorIndex(repoId: number): number {
  const id = String(repoId)
  let hash = 0
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash)
  }
  return Math.abs(hash) % 8
}

const FOLDER_COLORS = [
  { bg: '#E57373', fg: '#FFFFFF' },
  { bg: '#64B5F6', fg: '#FFFFFF' },
  { bg: '#81C784', fg: '#FFFFFF' },
  { bg: '#FFB74D', fg: '#FFFFFF' },
  { bg: '#BA68C8', fg: '#FFFFFF' },
  { bg: '#4DB6AC', fg: '#FFFFFF' },
  { bg: '#F06292', fg: '#FFFFFF' },
  { bg: '#7986CB', fg: '#FFFFFF' },
] as const

export function ReposList() {
  const navigate = useNavigate()
  const { repos, loading, error, fetchRepos } = useRepoStore()

  useEffect(() => {
    fetchRepos()
  }, [fetchRepos])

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

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && repos.length === 0 ? (
          <div className="divide-y divide-border">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                <div className="w-12 h-12 rounded-lg bg-muted shrink-0" />
                <div className="flex-1 py-0.5">
                  <div className="h-4 w-24 bg-muted rounded" />
                  <div className="mt-1.5 h-3 w-40 bg-muted rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchRepos()}>
              重试
            </Button>
          </div>
        ) : repos.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Code size={32} />
            </div>
            <p className="text-sm">还没有代码库，点击右上角创建</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {repos.map((repo) => {
              const color = FOLDER_COLORS[folderColorIndex(repo.id)]
              return (
                <div
                  role="button"
                  tabIndex={0}
                  key={repo.id}
                  onClick={() => navigate(`/repos/${repo.id}`)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      navigate(`/repos/${repo.id}`)
                    }
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors cursor-pointer"
                >
                  {/* Icon */}
                  <div
                    className="w-12 h-12 rounded-lg flex items-center justify-center shrink-0"
                    style={{ backgroundColor: color.bg, color: color.fg }}
                  >
                    <Code size={22} />
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="text-[17px] font-medium text-foreground truncate">
                      {repo.name}
                    </div>
                    <div className="flex items-center gap-1 text-xs text-muted-foreground mt-0.5 truncate">
                      {repo.repoType === 'local_path' ? (
                        <>
                          <FolderOpen size={12} className="shrink-0" />
                          <span className="truncate">{repo.localPath || '未配置路径'}</span>
                        </>
                      ) : repo.repoType === 'git' ? (
                        <>
                          <GitBranch size={12} className="shrink-0" />
                          <span className="truncate">{repo.gitUrl || '未配置 Git 地址'}</span>
                          <span className="shrink-0">· {repo.branch}</span>
                        </>
                      ) : (
                        <>
                          <FolderOpen size={12} className="shrink-0" />
                          <span>临时目录</span>
                        </>
                      )}
                    </div>
                  </div>

                  <ChevronRight size={18} className="text-muted-foreground shrink-0" />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
