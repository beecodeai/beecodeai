import { Activity, ArrowUpCircle, Monitor, Plus, Settings2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Badge, Button } from '@/components/ui'
import type { PsiLevel } from '@/lib/schemas/computer-capabilities'
import type { ConnectionStatus } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient, onStatus } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { barColor, formatAgo } from './resource-format'
import {
  listHealthPillText,
  listOnlineState,
  type StatusTone,
  summarizeStatus,
} from './status-summary'

type BuildEntry =
  | { state: 'loading' }
  | { state: 'ready'; buildId: string | null; online: boolean }
  | { state: 'unavailable' }

const STATUS_PILL_CLASS: Record<StatusTone, string> = {
  ok: 'bg-emerald-500/10 text-emerald-700',
  attention: 'bg-yellow-500/15 text-yellow-700',
  danger: 'bg-destructive/10 text-destructive',
  muted: 'bg-muted text-muted-foreground',
}

function pressureText(level: PsiLevel): string {
  if (level === 'critical') return '高压'
  if (level === 'warning') return '紧张'
  if (level === 'unavailable') return '—'
  return '正常'
}

function buildText(
  entry: BuildEntry | undefined,
  connected: boolean,
  installedBuildId: string | null,
): string {
  if (!connected || entry?.state === 'unavailable') return '不可用'
  if (!entry || entry.state === 'loading') return '正在读取…'
  if (!entry.online) return installedBuildId ?? '不可用'
  return entry.buildId ?? installedBuildId ?? '开发构建'
}

/** 有新版本才显示「可升级」；从未安装不算升级。 */
function hasNewerVersion(installedBuildId: string | null, latestBuildId: string | null): boolean {
  return installedBuildId !== null && latestBuildId !== null && installedBuildId !== latestBuildId
}

export function ComputersList() {
  const navigate = useNavigate()
  const computers = useComputerStore((state) => state.computers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const refreshComputerHealthList = useComputerStore((state) => state.refreshComputerHealthList)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [buildByComputerId, setBuildByComputerId] = useState<Record<number, BuildEntry>>({})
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
    let active = true
    const ids = activeComputers.map((computer) => computer.id)
    if (connectionStatus !== 'connected') {
      setBuildByComputerId(
        Object.fromEntries(ids.map((computerId) => [computerId, { state: 'unavailable' }])),
      )
      return () => {
        active = false
      }
    }

    setBuildByComputerId(
      Object.fromEntries(ids.map((computerId) => [computerId, { state: 'loading' }])),
    )
    const client = getClient()
    if (!client) return () => undefined

    for (const computerId of ids) {
      void client.computer
        .status({ id: computerId })
        .then((status) => {
          if (!active) return
          setBuildByComputerId((current) => ({
            ...current,
            [computerId]: {
              state: 'ready',
              buildId: status.buildId ?? null,
              online: status.online,
            },
          }))
        })
        .catch(() => {
          if (!active) return
          setBuildByComputerId((current) => ({
            ...current,
            [computerId]: { state: 'unavailable' },
          }))
        })
    }

    return () => {
      active = false
    }
  }, [activeComputers, connectionStatus])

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
              const pill = listHealthPillText(computer, entry)
              const lastKnown = Boolean(
                resource && (entry?.loading || entry?.error || connectionStatus !== 'connected'),
              )
              // 双独立标识：在线状态 = 圆点+文字；资源健康 = 右侧 pill
              const onlineState = listOnlineState(computer, entry)
              const issueText = summary.issues.join(' · ')
              const version = buildText(
                buildByComputerId[computer.id],
                connectionStatus === 'connected',
                computer.daemonInstalledBuildId,
              )
              const upgradeAvailable = hasNewerVersion(
                computer.daemonInstalledBuildId,
                computer.daemonLatestBuildId,
              )

              return (
                <article key={computer.id} className="rounded-2xl bg-background p-4 shadow-sm">
                  <div className="flex items-start gap-2.5">
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-lg font-semibold">{computer.name}</h2>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        归属：{computer.ownerDisplayName ?? '未设置'}
                      </p>
                      <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            onlineState === '在线' ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                          )}
                        />
                        <span className={onlineState === '在线' ? 'text-emerald-600' : undefined}>
                          {onlineState}
                        </span>
                        <span aria-hidden>·</span>
                        <span className="truncate" title={version}>
                          {`版本 ${version}`}
                        </span>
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
                    </div>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-1 text-xs font-medium',
                        STATUS_PILL_CLASS[pill.tone],
                      )}
                    >
                      {lastKnown && pill.text !== '无数据' ? `上次${pill.text}` : pill.text}
                    </span>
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

                  {resource ? (
                    <div
                      className={cn(
                        'mt-4 grid grid-cols-[1fr_1.25fr_.7fr] divide-x divide-border',
                        lastKnown && 'opacity-60',
                      )}
                    >
                      <div className="min-w-0 pr-3">
                        <p className="text-xs text-muted-foreground">磁盘</p>
                        <p className="mt-1 truncate text-sm font-semibold">
                          {resource.disk.status === 'unavailable'
                            ? '不可读取'
                            : `${Math.round(resource.disk.usedPercent)}% 已用`}
                        </p>
                        {resource.disk.status !== 'unavailable' && (
                          <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted">
                            <div
                              className={cn(
                                'h-full rounded-full',
                                barColor(resource.disk.usedPercent / 100),
                              )}
                              style={{
                                width: `${Math.min(100, Math.max(0, resource.disk.usedPercent))}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 px-3">
                        <p className="text-xs text-muted-foreground">系统压力</p>
                        <p className="mt-1 text-sm font-semibold leading-5">
                          内存{pressureText(resource.guard.psi.memory)} · IO
                          {pressureText(resource.guard.psi.io)}
                        </p>
                      </div>
                      <div className="min-w-0 pl-3">
                        <p className="text-xs text-muted-foreground">活跃会话</p>
                        <p className="mt-1 text-sm font-semibold">
                          {resource.activeSessionCount} 个
                        </p>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-4 rounded-lg bg-muted px-3 py-4 text-center text-sm text-muted-foreground">
                      {entry?.loading ? '正在获取资源数据…' : '暂无资源数据'}
                    </p>
                  )}

                  <div className="mt-4 grid grid-cols-2 gap-2 border-t border-border pt-3">
                    <Button
                      variant="outline"
                      size="default"
                      className="h-10 w-full rounded-lg px-3 text-sm font-medium"
                      aria-label={`查看详情 ${computer.name}`}
                      onClick={() => navigate(`/computers/${computer.id}`)}
                    >
                      <Settings2 size={15} className="mr-1.5 text-muted-foreground" />
                      查看详情
                    </Button>
                    <Button
                      variant="outline"
                      size="default"
                      className="h-10 w-full rounded-lg border-primary/25 bg-primary/[0.04] px-3 text-sm font-medium text-primary hover:border-primary/40 hover:bg-primary/[0.08] hover:text-primary active:bg-primary/[0.12]"
                      aria-label={`资源监控 ${computer.name}`}
                      onClick={() =>
                        navigate(`/resources/${computer.id}`, { state: { returnTo: '/computers' } })
                      }
                    >
                      <Activity size={15} className="mr-1.5" />
                      资源监控
                    </Button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
