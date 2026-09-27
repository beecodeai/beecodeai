/**
 * Model Provider List Page — 模型配置管理
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧 Brain 图标。
 * 支持创建、编辑。
 */

import { Brain, ChevronRight, CloudOff, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { STORAGE_KEYS } from '@/constants/config.js'
import type { ConnectionStatus } from '@/lib/sdk'
import { onStatus } from '@/services/agent-client'
import { useProviderStore } from '@/services/provider-store'

export function Models() {
  const navigate = useNavigate()
  const [connected, setConnected] = useState(false)
  const { providers, loading, error, fetchProviders } = useProviderStore()
  const myUserId = useOptionalAppRuntime()?.user?.id

  useEffect(() => {
    const unsub = onStatus((status: ConnectionStatus) => {
      setConnected(status === 'connected')
    })
    return unsub
  }, [])

  // Disconnected state
  if (!connected) {
    return (
      <PageLayout>
        <PageHeader title="我的模型" backButton />
        <div className="flex flex-col items-center justify-center flex-1 text-muted-foreground gap-4 px-6">
          <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
            <CloudOff size={32} className="opacity-40" />
          </div>
          <p className="text-sm">未连接设备</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              localStorage.removeItem(STORAGE_KEYS.SERVER_URL)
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
        title="我的模型"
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
            <p className="text-sm">还没有自己的模型，Agent 会用内置模型</p>
            <Button variant="ghost" size="sm" onClick={() => navigate('/models/create')}>
              创建模型配置
            </Button>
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
                  aria-label={`打开模型 ${provider.name}`}
                  onClick={() => navigate(`/models/${provider.id}/edit`)}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors"
                >
                  <div className="w-12 h-12 rounded-lg bg-accent flex items-center justify-center shrink-0">
                    <Brain size={20} className="text-accent-foreground" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[17px] font-medium text-foreground truncate">
                      {provider.name}
                      {provider.order != null && (
                        <span className="ml-1.5 text-[11px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded align-middle">
                          顺序 {provider.order}
                        </span>
                      )}
                      {provider.ownerUserId != null && provider.ownerUserId !== myUserId && (
                        <span className="ml-1.5 text-[11px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded align-middle">
                          {provider.ownerName ?? '其他用户'}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground truncate">
                      {provider.models.length} 个模型
                    </div>
                  </div>
                  <ChevronRight size={18} className="text-muted-foreground shrink-0" />
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 访问外部系统所需的凭证在各代码库的「凭证」页配置 */}
        <div className="px-4 py-4">
          <p className="text-xs text-muted-foreground text-center">
            访问外部系统所需的凭证在{' '}
            <button
              type="button"
              className="text-primary underline"
              onClick={() => navigate('/repos')}
            >
              代码库
            </button>{' '}
            的「凭证」页配置。
          </p>
        </div>
      </div>
    </PageLayout>
  )
}
