import { ChevronRight, Monitor, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { ConnectionStatus } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { onStatus } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { formatAgo } from './resource-format'
import { type StatusTone, summarizeStatus } from './status-summary'

const TONE_DOT: Record<StatusTone, string> = {
  ok: 'bg-emerald-500',
  attention: 'bg-yellow-500',
  danger: 'bg-destructive',
  muted: 'bg-muted-foreground/40',
}

export function ComputersList() {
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

  return (
    <PageLayout>
      <PageHeader
        title="电脑"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="添加电脑"
            onClick={() => navigate('/computers/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {computers.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Monitor size={32} />
            </div>
            <p className="text-sm">还没有电脑，点击右上角添加</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {computers.map((computer) => {
              const entry = healthByComputerId[computer.id]
              const summary = summarizeStatus(entry)
              const lastKnown = Boolean(
                entry?.resource && (entry.error || connectionStatus !== 'connected'),
              )
              const subtitle =
                summary.issues.length > 0 ? summary.issues.join(' · ') : summary.headline
              return (
                <div
                  role="button"
                  tabIndex={0}
                  key={computer.id}
                  aria-label={`打开电脑 ${computer.name}`}
                  onClick={() => navigate(`/computers/${computer.id}`)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      navigate(`/computers/${computer.id}`)
                    }
                  }}
                  className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
                >
                  <span
                    className={cn('h-2.5 w-2.5 shrink-0 rounded-full', TONE_DOT[summary.tone])}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[17px] font-medium">{computer.name}</p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {lastKnown ? `上次状态：${subtitle}` : subtitle}
                      {entry?.fetchedAt != null && ` · ${formatAgo(Date.now() - entry.fetchedAt)}`}
                    </p>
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
