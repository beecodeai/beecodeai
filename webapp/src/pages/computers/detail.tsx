import { ChevronDown, Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient, onStatus } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import type { ComputerCreateState } from './create'
import { InstallPanel } from './install-panel'
import { StatusBanner } from './overview'
import { formatAgo } from './resource-format'
import { ResourceSection } from './resource-section'
import { RuntimeSection } from './runtime-section'
import { summarizeStatus } from './status-summary'
import { TechInfo } from './tech-info'

function errorCode(error: unknown): string | undefined {
  if (isSdkError(error)) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code)
  }
  return undefined
}

function errorMessage(error: unknown, fallback: string): string {
  const code = errorCode(error)
  if (code === 'ComputerOffline') return '电脑离线'
  if (code === 'RuntimeUnavailable') return 'Runtime 信息当前不可用'
  if (code === 'OutcomeUnknown' || code === 'Timeout') {
    return '操作结果未知，已重新读取中心事实，请确认后再操作'
  }
  return error instanceof Error ? error.message : fallback
}

type DaemonBuild =
  | { computerId: number | undefined; state: 'loading'; buildId?: never }
  | { computerId: number | undefined; state: 'ready'; buildId?: string }
  | { computerId: number | undefined; state: 'unavailable'; buildId?: never }

function daemonBuildText(build: DaemonBuild): string {
  if (build.state === 'loading') return '正在读取…'
  if (build.state === 'unavailable') return '暂不可获取'
  return build.buildId ?? '开发构建'
}

export function ComputerDetail() {
  const { computerId: computerIdParam } = useParams()
  const computerId = parsePositiveIdParam(computerIdParam)
  const navigate = useNavigate()
  const location = useLocation()
  const existing = useComputerStore((state) =>
    state.computers.find((item) => item.id === computerId),
  )
  const health = useComputerStore((state) => state.healthByComputerId[computerId ?? 0])
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const [computer, setComputer] = useState<Computer | null>(existing ?? null)
  const [name, setName] = useState(existing?.name ?? '')
  const [centralLoading, setCentralLoading] = useState(!existing)
  const [centralError, setCentralError] = useState<string | null>(null)
  const runtimeInfos = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.itemsByComputerId[computerId],
  )
  const runtimeLoading = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.loadingByComputerId[computerId],
  )
  const runtimeError = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.errorByComputerId[computerId],
  )
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)
  const [deletedCommitted, setDeletedCommitted] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [closingSessionId, setClosingSessionId] = useState<number | null>(null)
  const [, setClock] = useState(0)
  const [installOpen, setInstallOpen] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const currentComputerId = useRef(computerId)
  currentComputerId.current = computerId
  const realtimeGeneration = useRef(0)
  const [daemonBuild, setDaemonBuild] = useState<DaemonBuild>({ computerId, state: 'loading' })
  const currentDaemonBuild: DaemonBuild =
    daemonBuild.computerId === computerId ? daemonBuild : { computerId, state: 'loading' }

  // 从创建页 replace 过来时默认展开安装指引
  useEffect(() => {
    if ((location.state as ComputerCreateState | null)?.justCreated) setInstallOpen(true)
  }, [location.state])

  const loadCentral = useCallback(async (): Promise<Computer | null> => {
    if (computerId === undefined) return null
    const requestedComputerId = computerId
    const client = getClient()
    if (!client) return null
    setCentralLoading(true)
    setCentralError(null)
    try {
      const value = await client.computer.get({ id: requestedComputerId })
      if (currentComputerId.current !== requestedComputerId) return null
      setComputer(value)
      setName(value.name)
      return value
    } catch (error) {
      if (currentComputerId.current !== requestedComputerId) return null
      if (isSdkError(error) && error.code === 'ComputerNotFound') {
        setComputer(null)
        setCentralError('电脑不存在')
      } else {
        setCentralError(errorMessage(error, '中心信息不可用'))
      }
      return null
    } finally {
      if (currentComputerId.current === requestedComputerId) setCentralLoading(false)
    }
  }, [computerId])

  const loadRealtime = useCallback(
    async (forceRuntime = false) => {
      if (computerId === undefined) return
      const requestedComputerId = computerId
      const generation = ++realtimeGeneration.current
      const isCurrent = () =>
        currentComputerId.current === requestedComputerId &&
        realtimeGeneration.current === generation
      const client = getClient()
      setDaemonBuild({ computerId: requestedComputerId, state: 'loading' })
      await Promise.all([
        refreshComputerHealth(requestedComputerId),
        fetchRuntimeInfos(requestedComputerId, { force: forceRuntime }),
        client
          ? client.computer
              .status({ computerId: requestedComputerId })
              .then((status) => {
                if (!isCurrent()) return
                setDaemonBuild(
                  status.buildId
                    ? { computerId: requestedComputerId, state: 'ready', buildId: status.buildId }
                    : { computerId: requestedComputerId, state: 'ready' },
                )
              })
              .catch(() => {
                if (isCurrent())
                  setDaemonBuild({ computerId: requestedComputerId, state: 'unavailable' })
              })
          : Promise.resolve().then(() => {
              if (isCurrent())
                setDaemonBuild({ computerId: requestedComputerId, state: 'unavailable' })
            }),
      ])
    },
    [computerId, fetchRuntimeInfos, refreshComputerHealth],
  )

  useEffect(
    () =>
      onStatus((status) => {
        setConnectionStatus(status)
        if (status === 'disconnected') {
          realtimeGeneration.current++
          setDaemonBuild({ computerId: currentComputerId.current, state: 'unavailable' })
        }
      }),
    [],
  )

  useEffect(() => {
    let active = true
    void (async () => {
      const central = await loadCentral()
      if (!active) return
      if (central?.deletedAt === null) await loadRealtime()
      else if (central === null && currentComputerId.current === computerId)
        setDaemonBuild({ computerId, state: 'unavailable' })
    })()
    return () => {
      active = false
    }
  }, [computerId, loadCentral, loadRealtime])

  // 定时重渲染，让「X 分钟前」保持新鲜
  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const deleted = computer?.deletedAt !== null && computer !== null

  async function refreshAll() {
    const central = await loadCentral()
    if (central?.deletedAt === null) await loadRealtime(true)
  }

  async function rename() {
    if (computerId === undefined || !name.trim()) return
    setMutationError(null)
    try {
      await useComputerStore.getState().renameComputer(computerId, name)
      const actual = await loadCentral()
      if (actual) toast.success('名称已更新')
    } catch (error) {
      setMutationError(errorMessage(error, '重命名失败'))
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        await loadCentral()
      }
    }
  }

  async function remove() {
    if (computerId === undefined) return
    if (!window.confirm('删除这台电脑？中心删除会结束其未完成 Session。')) return
    setMutationError(null)
    try {
      await useComputerStore.getState().deleteComputer(computerId)
      setDeletedCommitted(true)
      setComputer((value) => (value ? { ...value, deletedAt: Date.now() } : value))
    } catch (error) {
      setMutationError(errorMessage(error, '删除失败'))
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        const actual = await loadCentral()
        if (actual?.deletedAt !== null) setDeletedCommitted(true)
      }
    }
  }

  async function closeSession(sessionId: number) {
    if (computerId === undefined) return
    if (!window.confirm('关闭这个会话并释放资源？')) return
    const client = getClient()
    if (!client) return
    setClosingSessionId(sessionId)
    try {
      await client.session.close({ sessionId })
      await refreshComputerHealth(computerId)
    } catch (error) {
      toast.error(errorMessage(error, '关闭会话失败'))
    } finally {
      setClosingSessionId(null)
    }
  }

  if (centralLoading && !computer) {
    return (
      <PageLayout>
        <PageHeader title="电脑" backButton="/computers" />
        <p className="p-4 text-sm text-muted-foreground">正在读取中心信息…</p>
      </PageLayout>
    )
  }

  if (!computer) {
    return (
      <PageLayout>
        <PageHeader title="电脑" backButton="/computers" />
        <div className="space-y-3 p-4">
          <p>{centralError ?? '电脑不存在'}</p>
          <Button variant="outline" onClick={() => void loadCentral()}>
            重试
          </Button>
        </div>
      </PageLayout>
    )
  }

  const summary = summarizeStatus(health)
  const lastKnown = Boolean(health?.resource && (health.error || connectionStatus !== 'connected'))

  return (
    <PageLayout>
      <PageHeader title={computer.name} backButton="/computers" />
      <div className="flex-1 space-y-4 overflow-auto p-0">
        {!deleted && <StatusBanner summary={summary} lastKnown={lastKnown} />}

        {(deletedCommitted || mutationError || deleted) && (
          <div className="space-y-2 px-4 pt-3">
            {deletedCommitted && (
              <div className="rounded-lg bg-emerald-500/10 p-3 text-sm text-emerald-700">
                删除已提交
              </div>
            )}
            {mutationError && (
              <div className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
                {mutationError}
              </div>
            )}
            {deleted && <div className="rounded-lg bg-muted p-3 text-sm">已删除</div>}
          </div>
        )}

        {!deleted && (
          <>
            {/* 设置 */}
            <section className="divide-y divide-border">
              <div className="flex items-center gap-2 px-4 py-3">
                <span className="shrink-0 text-[15px] text-foreground/70">名称</span>
                <Input
                  aria-label="显示名称"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  className="flex-1"
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!name.trim()}
                  onClick={() => void rename()}
                >
                  保存
                </Button>
              </div>
              {computerId !== undefined && (
                <>
                  <button
                    type="button"
                    aria-expanded={installOpen}
                    onClick={() => setInstallOpen((value) => !value)}
                    className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors active:bg-muted/50"
                  >
                    <span className="text-[15px]">安装 / 重新安装</span>
                    <ChevronDown
                      size={16}
                      className={cn(
                        'text-muted-foreground transition-transform',
                        installOpen && 'rotate-180',
                      )}
                    />
                  </button>
                  {installOpen && <InstallPanel computerId={computerId} />}
                  <TechInfo
                    computerId={computerId}
                    daemonBuildText={daemonBuildText(currentDaemonBuild)}
                    entry={health}
                  />
                </>
              )}
            </section>

            {/* 资源状态 */}
            <section>
              <div className="flex items-center justify-between px-4 py-3">
                <h2 className="text-sm font-medium text-muted-foreground">
                  资源状态
                  {health?.fetchedAt !== null && health?.fetchedAt !== undefined && (
                    <span className="ml-2 text-xs text-muted-foreground">
                      更新于 {formatAgo(Date.now() - health.fetchedAt)}
                    </span>
                  )}
                </h2>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="刷新实时资源"
                  disabled={health?.loading}
                  onClick={() => void refreshAll()}
                >
                  {health?.loading ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <RefreshCw size={14} />
                  )}
                </Button>
              </div>
              {health?.error && (
                <p className="px-4 pb-2 text-sm text-destructive">{health.error}</p>
              )}
              {health?.resource ? (
                <ResourceSection
                  resource={health.resource}
                  closingSessionId={closingSessionId}
                  runtimeInfos={runtimeInfos}
                  onOpenSession={(taskId, sessionId) =>
                    navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
                  }
                  onCloseSession={(sessionId) => void closeSession(sessionId)}
                />
              ) : (
                <p className="px-4 pb-4 text-sm text-muted-foreground">
                  {health?.loading ? '正在刷新…' : '暂无资源数据'}
                </p>
              )}
            </section>

            {/* 运行环境 */}
            <section className="border-t">
              <RuntimeSection
                runtimeInfos={runtimeInfos ?? []}
                loading={Boolean(runtimeLoading)}
                error={runtimeError ?? null}
                onRetry={() =>
                  computerId !== undefined && void fetchRuntimeInfos(computerId, { force: true })
                }
              />
            </section>

            <div className="px-4 py-3" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
              <Button variant="destructive" className="w-full" onClick={() => void remove()}>
                删除电脑
              </Button>
            </div>
          </>
        )}
      </div>
    </PageLayout>
  )
}
