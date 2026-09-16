/**
 * Credential List Page — 凭证列表
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧 Key 图标。
 */

import { ChevronRight, Key, Plus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client.js'
import { useRepoStore } from '@/services/repo-store'

export function CredentialList() {
  const navigate = useNavigate()
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)

  const fetchCredentials = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const client = getClient()
      if (!client) {
        setError('SDK client 未初始化')
        return
      }
      const result = await client.credential.list()
      setCredentials(result)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败')
      toast.error('加载凭证列表失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchCredentials()
  }, [fetchCredentials])

  useEffect(() => {
    void fetchRepos()
  }, [fetchRepos])

  const repoName = (repoId: number | null) => {
    if (repoId === null) return '未归属代码库'
    const repo = repos.find((item) => item.id === repoId)
    return `归属：${repo?.name ?? `代码库已删除 #${repoId}`}`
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
            onClick={() => navigate('/credentials/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && credentials.length === 0 ? (
          <div className="divide-y divide-border">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                <div className="w-12 h-12 rounded-lg bg-muted shrink-0" />
                <div className="flex-1 py-0.5">
                  <div className="h-4 w-24 bg-muted rounded" />
                  <div className="mt-1.5 h-3 w-32 bg-muted rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={fetchCredentials}>
              重试
            </Button>
          </div>
        ) : credentials.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Key size={32} />
            </div>
            <p className="text-sm">还没有凭证</p>
            <p className="text-center text-xs">添加后，AI 可在任务中访问对应系统。</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {credentials.map((ds) => (
              <div
                role="button"
                tabIndex={0}
                key={ds.id}
                onClick={() => navigate(`/credentials/${ds.id}/edit`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    navigate(`/credentials/${ds.id}/edit`)
                  }
                }}
                className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors cursor-pointer"
              >
                <div className="w-12 h-12 rounded-lg bg-accent flex items-center justify-center shrink-0">
                  <Key size={20} className="text-accent-foreground" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[17px] font-medium text-foreground truncate">{ds.name}</div>
                  <div className="text-xs text-muted-foreground mt-0.5 truncate">
                    {repoName(ds.repoId)}
                    {ds.autoMaterialize ? ' · 任务启动时自动带上' : ''}
                  </div>
                  {(ds.description || ds.instructions) && (
                    <div className="text-xs text-muted-foreground mt-0.5 truncate">
                      {(ds.description || ds.instructions || '').slice(0, 50)}
                    </div>
                  )}
                </div>
                <ChevronRight size={18} className="text-muted-foreground shrink-0" />
              </div>
            ))}
          </div>
        )}

        {/* AI 模型在「模型」页面管理 */}
        <div className="px-4 py-4">
          <p className="text-xs text-muted-foreground text-center">
            AI 模型在{' '}
            <button
              type="button"
              className="text-primary underline"
              onClick={() => navigate('/models')}
            >
              模型
            </button>{' '}
            页面管理。
          </p>
        </div>
      </div>
    </PageLayout>
  )
}
