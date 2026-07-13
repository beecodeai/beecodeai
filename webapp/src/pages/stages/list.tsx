/**
 * Stage List Page — 阶段列表页
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧颜色圆点。
 */

import { ChevronRight, Layers, Plus } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Badge, Button } from '@/components/ui'
import { useStageStore } from '@/services/stage-store'

export function StageList() {
  const navigate = useNavigate()
  const { stages, loading, error, fetchStages } = useStageStore()

  useEffect(() => {
    fetchStages()
  }, [fetchStages])

  return (
    <PageLayout>
      <PageHeader
        title="阶段管理"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            onClick={() => navigate('/stages/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && stages.length === 0 ? (
          <div className="divide-y divide-border">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                <div className="w-3 h-3 rounded-full bg-muted shrink-0" />
                <div className="flex-1 py-0.5">
                  <div className="h-4 w-24 bg-muted rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchStages()}>
              重试
            </Button>
          </div>
        ) : stages.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Layers size={32} />
            </div>
            <p className="text-sm">还没有阶段，点击右上角创建</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {stages
              .slice()
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((stage) => (
                <div
                  role="button"
                  tabIndex={0}
                  key={stage.id}
                  onClick={() => navigate(`/stages/${stage.id}/edit`)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      navigate(`/stages/${stage.id}/edit`)
                    }
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors cursor-pointer"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[17px] font-medium text-foreground truncate">
                        {stage.id}
                      </span>
                      {stage.bossOnly && (
                        <Badge variant="secondary" className="shrink-0 text-[10px] px-1.5 py-0">
                          BOSS
                        </Badge>
                      )}
                    </div>
                    {stage.autoComment && (
                      <div className="text-xs text-muted-foreground mt-0.5 truncate">
                        {stage.autoComment.slice(0, 50)}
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
