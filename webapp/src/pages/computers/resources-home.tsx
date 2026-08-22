/**
 * 资源监控列表页（/resources）
 *
 * 我的 → 资源监控 的入口页：展示各电脑的在线状态与健康摘要，
 * 点击进入单台电脑的完整监控页 /resources/:computerId。
 * 与电脑列表（配置管理）职责分离：这里是运行观察。
 */

import { ChevronRight, Monitor } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import type { ConnectionStatus } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { onStatus } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { STATUS_DOT_CLASS } from './overview'
import { listRowStatusText } from './status-summary'

export function ResourcesHome() {
  const navigate = useNavigate()
  const computers = useComputerStore((state) => state.computers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const refreshComputerHealthList = useComputerStore((state) => state.refreshComputerHealthList)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')

  useEffect(() => onStatus(setConnectionStatus), [])

  useEffect(() => {
    if (connectionStatus !== 'connected') return
    const ids = computers.map((computer) => computer.id)
    void refreshComputerHealthList(ids)
  }, [computers, connectionStatus, refreshComputerHealthList])

  // 定时重渲染，让「X 分钟前」保持新鲜
  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const activeComputers = computers.filter((computer) => computer.deletedAt === null)

  return (
    <PageLayout>
      <PageHeader title="资源监控" backButton="/home?tab=profile" />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {activeComputers.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Monitor size={32} />
            </div>
            <p className="text-sm">还没有电脑，先在「我的 → 电脑」中添加</p>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {activeComputers.map((computer) => {
              const status = listRowStatusText(
                computer,
                healthByComputerId[computer.id],
                Date.now(),
              )
              return (
                <div
                  role="button"
                  tabIndex={0}
                  key={computer.id}
                  aria-label={`查看资源监控 ${computer.name}`}
                  onClick={() => navigate(`/resources/${computer.id}`)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      navigate(`/resources/${computer.id}`)
                    }
                  }}
                  className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
                >
                  <span
                    className={cn(
                      'h-2.5 w-2.5 shrink-0 rounded-full',
                      STATUS_DOT_CLASS[status.tone],
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[17px] font-medium">{computer.name}</p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{status.text}</p>
                  </div>
                  <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
