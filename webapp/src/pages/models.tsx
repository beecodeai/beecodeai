/**
 * Model Provider List Page — 模型配置管理
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧 Brain 图标。
 * 支持创建、编辑、同步配置。
 */

import { Brain, ChevronRight, CloudOff, Loader2, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { STORAGE_KEYS } from '@/constants/config.js'
import type { ConnectionStatus } from '@/lib/sdk'
import { onStatus } from '@/services/agent-client'
import { cleanModelName } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'

export function Models() {
  const navigate = useNavigate()
  const [connected, setConnected] = useState(false)
  const { providers, loading, error, fetchProviders, syncProviders } = useProviderStore()
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    const unsub = onStatus((status: ConnectionStatus) => {
      setConnected(status === 'connected')
    })
    return unsub
  }, [])

  useEffect(() => {
    if (connected) {
      fetchProviders()
    }
  }, [connected, fetchProviders])

  async function handleSync() {
    setSyncing(true)
    try {
      const result = await syncProviders()
      toast.success(`同步完成：新增 ${result.synced}，更新 ${result.updated}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '同步失败')
    } finally {
      setSyncing(false)
    }
  }

  // Disconnected state
  if (!connected) {
    return (
      <PageLayout>
        <PageHeader title="模型" backButton />
        <div className="flex flex-col items-center justify-center flex-1 text-muted-foreground gap-4 px-6">
          <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
            <CloudOff size={32} className="opacity-40" />
          </div>
          <p className="text-sm">未连接设备</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              localStorage.removeItem(STORAGE_KEYS.DAEMON_URL)
              window.location.reload()
            }}
          >
            去连接
          </Button>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title="模型"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            onClick={() => navigate('/models/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {/* Loading */}
        {loading && providers.length === 0 && (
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
        )}

        {/* Error */}
        {!loading && error && (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchProviders()}>
              重试
            </Button>
          </div>
        )}

        {/* Empty */}
        {!loading && !error && providers.length === 0 && (
          <div className="flex flex-col items-center justify-center min-h-[60vh] text-muted-foreground gap-4 px-6">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Brain size={32} className="opacity-40" />
            </div>
            <p className="text-sm">暂无模型配置</p>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => navigate('/models/create')}>
                手动创建
              </Button>
              <Button variant="ghost" size="sm" onClick={handleSync} disabled={syncing}>
                {syncing ? (
                  <Loader2 size={14} className="animate-spin mr-1" />
                ) : (
                  <RefreshCw size={14} className="mr-1" />
                )}
                同步配置
              </Button>
            </div>
          </div>
        )}

        {/* List */}
        {!loading && !error && providers.length > 0 && (
          <div className="animate-page-enter">
            <div className="divide-y divide-border">
              {providers.map((provider) => (
                <button
                  type="button"
                  key={provider.id}
                  onClick={() => navigate(`/models/${provider.id}/edit`)}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors"
                >
                  <div className="w-12 h-12 rounded-lg bg-accent flex items-center justify-center shrink-0">
                    <Brain size={20} className="text-accent-foreground" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[17px] font-medium text-foreground truncate">
                      {provider.id}
                      {provider.order != null && (
                        <span className="ml-1.5 text-[11px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded align-middle">
                          #{provider.order}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground truncate">
                      {cleanModelName(provider.env.ANTHROPIC_MODEL || provider.env.OPENAI_MODEL) ||
                        '未配置模型'}
                    </div>
                  </div>
                  <ChevronRight size={18} className="text-muted-foreground shrink-0" />
                </button>
              ))}
            </div>

            {/* Sync button */}
            <div className="px-4 py-4">
              <Button
                variant="ghost"
                size="sm"
                className="w-full"
                onClick={handleSync}
                disabled={syncing}
              >
                {syncing ? (
                  <Loader2 size={14} className="animate-spin mr-1.5" />
                ) : (
                  <RefreshCw size={14} className="mr-1.5" />
                )}
                同步配置
              </Button>
              <p className="text-xs text-muted-foreground text-center mt-1">
                从 ccc.json 同步模型配置到数据库
              </p>
            </div>
          </div>
        )}

        {/* 调用外部系统所需的凭据在「凭据」页面配置 */}
        <div className="px-4 py-4">
          <p className="text-xs text-muted-foreground text-center">
            调用外部系统所需的凭据在{' '}
            <button
              type="button"
              className="text-primary underline"
              onClick={() => navigate('/credentials')}
            >
              凭据
            </button>{' '}
            页面配置。
          </p>
        </div>
      </div>
    </PageLayout>
  )
}
