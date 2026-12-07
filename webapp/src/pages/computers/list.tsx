import { Activity, ArrowUpCircle, ChevronRight, Monitor, Plus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Badge, Button } from '@/components/ui'
import type { ConnectionStatus } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { onStatus } from '@/services/agent-client'
import { type ComputerStatusEntry, useComputerStore } from '@/services/computer-store'
import { formatBytes } from '@/utils/format-bytes'
import { computerPresence } from './computer-presence'
import { canUpgradeOnPlatform } from './daemon-version'
import {
  formatAgo,
  MEMORY_USED_CRITICAL_PERCENT,
  MEMORY_USED_WARNING_PERCENT,
  usageTextColor,
} from './resource-format'
import { listComputerStatus, STATUS_TONE_STYLE, summarizeStatus } from './status-summary'

function buildText(entry: ComputerStatusEntry | undefined, connected: boolean): string {
  if (!connected) return '暂不可获取'
  if (!entry || entry.loading) return '正在读取…'
  const status = entry.status
  if (!status) return '暂不可获取'
  if (!status.online) return status.installedBuildId ?? '暂不可获取'
  return status.buildId ?? status.installedBuildId ?? '开发构建'
}

export function ComputersList() {
  const navigate = useNavigate()
  const computers = useComputerStore((state) => state.computers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const refreshComputerHealthList = useComputerStore((state) => state.refreshComputerHealthList)
  const statusByComputerId = useComputerStore((state) => state.statusByComputerId)
  const refreshComputerStatusList = useComputerStore((state) => state.refreshComputerStatusList)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const activeComputers = useMemo(
    () => computers.filter((computer) => computer.deletedAt === null),
    [computers],
  )

  useEffect(() => onStatus(setConnectionStatus), [])

  useEffect(() => {
    if (connectionStatus !== 'connected') return
    const ids = activeComputers.map((computer) => computer.id)
    void refreshComputerHealthList(ids)
  }, [activeComputers, connectionStatus, refreshComputerHealthList])

  useEffect(() => {
    if (connectionStatus !== 'connected') return
    void refreshComputerStatusList(activeComputers.map((computer) => computer.id))
  }, [activeComputers, connectionStatus, refreshComputerStatusList])

  // 定时重渲染，让「X 分钟前」保持新鲜
  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const now = Date.now()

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
      <div
        className="flex-1 overflow-auto bg-muted/70"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        {activeComputers.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-background">
              <Monitor size={32} />
            </div>
            <p className="text-sm">还没有电脑，点击右上角添加</p>
          </div>
        ) : (
          <div className="animate-page-enter space-y-3 px-3 py-3">
            <p className="px-1 text-sm text-muted-foreground">{activeComputers.length} 台电脑</p>
            {activeComputers.map((computer) => {
              const entry = healthByComputerId[computer.id]
              const resource = entry?.resource ?? null
              const summary = summarizeStatus(entry)
              const lastKnown = Boolean(
                resource && (entry?.loading || entry?.error || connectionStatus !== 'connected'),
              )
              const issueText = summary.issues.join(' · ')
              const statusEntry = statusByComputerId[computer.id]
              const daemonStatus = statusEntry?.status
              const presence = computerPresence(computer, daemonStatus ?? null)
              // 未安装没有版本可言，不渲染版本段
              const version =
                presence === 'uninstalled'
                  ? null
                  : buildText(statusEntry, connectionStatus === 'connected')
              // 未安装是独立状态，优先于资源/离线 pill
              const status =
                presence === 'uninstalled'
                  ? { tone: 'attention' as const, text: '未安装' }
                  : listComputerStatus(computer, entry)
              // 离线无法升级，不显示「可升级」
              const upgradeAvailable =
                connectionStatus === 'connected' &&
                daemonStatus != null &&
                daemonStatus.online &&
                canUpgradeOnPlatform(
                  daemonStatus.platform,
                  daemonStatus.installedBuildId,
                  daemonStatus.latestBuildId,
                )
              const openDetail = () => navigate(`/computers/${computer.id}`)

              return (
                <div
                  key={computer.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`打开电脑 ${computer.name}`}
                  onClick={openDetail}
                  onKeyDown={(event) => {
                    // 只处理卡片自身聚焦；内部「资源监控」按钮的按键不冒泡成整卡跳转
                    if (event.target !== event.currentTarget) return
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      openDetail()
                    }
                  }}
                  className="cursor-pointer rounded-2xl bg-background p-4 text-left shadow-sm transition-colors active:bg-muted/40"
                >
                  <div className="flex items-start gap-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <h2 className="min-w-0 text-scroll text-lg font-semibold">
                          {computer.name}
                        </h2>
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          归属 {computer.ownerDisplayName ?? '未设置'}
                        </span>
                      </div>
                      {(version !== null || upgradeAvailable) && (
                        <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                          {version !== null && (
                            <span className="min-w-0 flex-1 text-scroll" title={version}>
                              {`版本 ${version}`}
                            </span>
                          )}
                          {upgradeAvailable && (
                            <Badge
                              variant="outline"
                              className="shrink-0 gap-1 border-primary/30 px-1.5 text-[10px] font-medium text-primary"
                            >
                              <ArrowUpCircle size={11} />
                              可升级
                            </Badge>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {status && (
                        <span
                          className={cn(
                            'rounded-full px-2 py-1 text-xs font-medium',
                            STATUS_TONE_STYLE[status.tone].bg,
                            STATUS_TONE_STYLE[status.tone].text,
                          )}
                        >
                          {status.text}
                        </span>
                      )}
                      <ChevronRight size={16} className="text-muted-foreground" aria-hidden />
                    </div>
                  </div>

                  {issueText && (
                    <p
                      className={cn(
                        'mt-3 rounded-lg px-3 py-2 text-sm',
                        summary.tone === 'danger'
                          ? 'bg-destructive/10 text-destructive'
                          : 'bg-yellow-500/10 text-yellow-700',
                        lastKnown && 'opacity-70',
                      )}
                    >
                      {lastKnown ? `上次状态：${issueText}` : issueText}
                    </p>
                  )}

                  {lastKnown && entry?.fetchedAt != null && (
                    <p className="mt-3 text-xs text-muted-foreground">
                      上次数据 · {formatAgo(now - entry.fetchedAt)}
                    </p>
                  )}

                  {resource && (
                    <>
                      <div className={cn('mt-3 space-y-2.5', lastKnown && 'opacity-60')}>
                        <div className="flex items-center justify-between gap-3">
                          <span className="shrink-0 text-xs text-muted-foreground">磁盘</span>
                          <span className="min-w-0 text-scroll text-sm text-muted-foreground">
                            {resource.disk.status === 'unavailable' ? (
                              '暂不可获取'
                            ) : (
                              <>
                                已用{' '}
                                <span
                                  className={usageTextColor(
                                    resource.disk.usedPercent,
                                    resource.disk.warningPercent,
                                    resource.disk.blockPercent,
                                  )}
                                >
                                  {formatBytes(resource.disk.usedBytes)}
                                </span>{' '}
                                / 共 {formatBytes(resource.disk.totalBytes)}
                              </>
                            )}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-3">
                          <span className="shrink-0 text-xs text-muted-foreground">内存</span>
                          <span className="min-w-0 text-scroll text-sm text-muted-foreground">
                            {resource.systemMemory ? (
                              <>
                                已用{' '}
                                <span
                                  className={usageTextColor(
                                    resource.systemMemory.usedPercent,
                                    MEMORY_USED_WARNING_PERCENT,
                                    MEMORY_USED_CRITICAL_PERCENT,
                                  )}
                                >
                                  {formatBytes(
                                    resource.systemMemory.totalBytes -
                                      resource.systemMemory.availableBytes,
                                  )}
                                </span>{' '}
                                / 共 {formatBytes(resource.systemMemory.totalBytes)}
                              </>
                            ) : (
                              '暂不可获取'
                            )}
                          </span>
                        </div>
                      </div>
                      <div className="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3">
                        <span className="text-sm text-muted-foreground">
                          {resource.activeSessionCount} 个对话进行中
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          className="rounded-lg border-primary/25 bg-primary/[0.04] text-primary hover:border-primary/40 hover:bg-primary/[0.08] hover:text-primary active:bg-primary/[0.12]"
                          aria-label={`资源监控 ${computer.name}`}
                          onClick={(event) => {
                            event.stopPropagation()
                            navigate(`/resources/${computer.id}`, {
                              state: { returnTo: '/computers' },
                            })
                          }}
                        >
                          <Activity size={15} className="mr-1.5" />
                          资源监控
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
