/**
 * Data Source List Page — 数据源列表
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧 Database 图标。
 */

import { ChevronRight, Database, Plus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { DataSourceResponse } from '@/lib/sdk/modules/data-source.js'
import { getClient } from '@/services/agent-client.js'

export function DataSourceList() {
  const navigate = useNavigate()
  const [dataSources, setDataSources] = useState<DataSourceResponse[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const fetchDataSources = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const client = getClient()
      if (!client) {
        setError('SDK client 未初始化')
        return
      }
      const result = await client.dataSource.list()
      setDataSources(result)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败')
      toast.error('加载数据源列表失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchDataSources()
  }, [fetchDataSources])

  return (
    <PageLayout>
      <PageHeader
        title="数据源"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            onClick={() => navigate('/data-sources/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && dataSources.length === 0 ? (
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
            <Button variant="ghost" size="sm" onClick={fetchDataSources}>
              重试
            </Button>
          </div>
        ) : dataSources.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Database size={32} />
            </div>
            <p className="text-sm">暂无数据源，点击右上角创建</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {dataSources.map((ds) => (
              <div
                role="button"
                tabIndex={0}
                key={ds.id}
                onClick={() => navigate(`/data-sources/${ds.id}/edit`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    navigate(`/data-sources/${ds.id}/edit`)
                  }
                }}
                className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors cursor-pointer"
              >
                <div className="w-12 h-12 rounded-lg bg-accent flex items-center justify-center shrink-0">
                  <Database size={20} className="text-accent-foreground" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[17px] font-medium text-foreground truncate">{ds.name}</div>
                  {ds.description && (
                    <div className="text-xs text-muted-foreground mt-0.5 truncate">
                      {ds.description.slice(0, 50)}
                    </div>
                  )}
                </div>
                <ChevronRight size={18} className="text-muted-foreground shrink-0" />
              </div>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
