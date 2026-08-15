import { House, Monitor, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { ConnectionStatus } from '@/lib/sdk'
import { onStatus } from '@/services/agent-client'
import { type ComputerHealthEntry, useComputerStore } from '@/services/computer-store'
import { formatAgo } from './resource-format'

function reachabilityText(entry: ComputerHealthEntry | undefined): string {
  if (!entry || entry.reachability === 'unknown' || entry.reachability === 'loading')
    return '检测中…'
  if (entry.reachability === 'online') return '在线'
  if (entry.reachability === 'offline') return '离线'
  return '状态异常'
}

function healthText(entry: ComputerHealthEntry | undefined): string | null {
  if (!entry?.health) return null
  if (entry.health.level === 'ok') return '系统运行正常'
  return entry.health.text
}

export function ComputersList() {
  const navigate = useNavigate()
  const computers = useComputerStore((state) => state.computers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const refreshComputerHealthList = useComputerStore((state) => state.refreshComputerHealthList)
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')

  useEffect(() => onStatus(setConnectionStatus), [])

  useEffect(() => {
    if (connectionStatus !== 'connected') return
    const ids = computers
      .filter((computer) => computer.deletedAt === null)
      .map((computer) => computer.id)
    void refreshComputerHealthList(ids)
  }, [computers, connectionStatus, refreshComputerHealthList])

  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <PageLayout>
      <PageHeader
        title="电脑"
        backButton
        rightAction={
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              aria-label="进入首页"
              onClick={() => navigate('/home')}
            >
              <House size={20} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label="添加电脑"
              onClick={() => navigate('/computers/create')}
            >
              <Plus size={20} />
            </Button>
          </div>
        }
      />
      <div className="flex-1 overflow-auto p-4">
        {computers.length === 0 ? (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-center">
            <Monitor size={40} className="text-muted-foreground" />
            <p className="font-medium">还没有电脑</p>
            <p className="text-sm text-muted-foreground">添加电脑后会获得安装命令</p>
            <Button onClick={() => navigate('/computers/create')}>添加电脑</Button>
          </div>
        ) : (
          <div className="divide-y divide-border rounded-xl border">
            {computers.map((computer) => {
              const entry = healthByComputerId[computer.id]
              const health = healthText(entry)
              const lastKnown = Boolean(
                entry?.resource && (entry.error || connectionStatus !== 'connected'),
              )
              return (
                <div key={computer.id} className="flex items-center gap-2 p-4">
                  <button
                    type="button"
                    aria-label={`打开电脑 ${computer.displayName}`}
                    className="min-w-0 flex-1 text-left"
                    onClick={() => navigate(`/computers/${computer.id}`)}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <p className="font-medium">{computer.displayName}</p>
                      <span
                        className={
                          entry?.reachability === 'online'
                            ? 'text-xs font-medium text-emerald-600'
                            : 'text-xs font-medium text-muted-foreground'
                        }
                      >
                        {reachabilityText(entry)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{computer.id}</p>
                    {health && (
                      <p className="mt-2 text-sm">
                        {lastKnown ? '上次状态：' : ''}
                        {health}
                      </p>
                    )}
                    {entry?.error && <p className="mt-1 text-xs text-destructive">{entry.error}</p>}
                    {entry?.fetchedAt !== null && entry?.fetchedAt !== undefined && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {lastKnown ? '上次更新于' : '更新于'}{' '}
                        {formatAgo(Date.now() - entry.fetchedAt)}
                      </p>
                    )}
                  </button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`刷新 ${computer.displayName}`}
                    disabled={entry?.loading}
                    onClick={() => void refreshComputerHealth(computer.id)}
                  >
                    <RefreshCw size={16} className={entry?.loading ? 'animate-spin' : undefined} />
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
