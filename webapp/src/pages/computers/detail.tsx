import { Cpu, Gauge, Layers, RefreshCw, Server } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import { formatTaskReference } from '@/lib/display-labels'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { Computer, ComputerResource } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { isSdkError } from '@/lib/sdk'
import { getClient, onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { HeavyResourceRow } from './heavy-resource-row'
import { HealthBanner, InfoRow, PsiPill } from './overview'
import {
  btrfsHealthSummary,
  btrfsSubvolumeSummary,
  deriveHealth,
  formatAgo,
  formatBytes,
  formatCores,
  sortSessions,
} from './resource-format'
import { SessionResourceRow } from './session-resource-row'
import { cpuTemperatureSummary, ThermalSection } from './thermal-section'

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

export function ComputerDetail() {
  const { computerId: computerIdParam } = useParams()
  const computerId = parsePositiveIdParam(computerIdParam)
  const navigate = useNavigate()
  const existing = useComputerStore((state) =>
    state.computers.find((item) => item.id === computerId),
  )
  const health = useComputerStore((state) => state.healthByComputerId[computerId ?? 0])
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const [computer, setComputer] = useState<Computer | null>(existing ?? null)
  const [name, setName] = useState(existing?.name ?? '')
  const [centralLoading, setCentralLoading] = useState(!existing)
  const [centralError, setCentralError] = useState<string | null>(null)
  const runtimeInfos = useRuntimeInfoStore((state) => state.itemsByComputerId[computerId ?? 0])
  const runtimeLoading = useRuntimeInfoStore((state) => state.loadingByComputerId[computerId ?? 0])
  const runtimeError = useRuntimeInfoStore((state) => state.errorByComputerId[computerId ?? 0])
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)
  const [deletedCommitted, setDeletedCommitted] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [closingSessionId, setClosingSessionId] = useState<number | null>(null)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const currentComputerId = useRef(computerId)
  currentComputerId.current = computerId
  const realtimeGeneration = useRef(0)
  const [daemonBuild, setDaemonBuild] = useState<{
    computerId: number | undefined
    state: 'loading' | 'ready' | 'unavailable'
    buildId?: string
  }>({ computerId, state: 'loading' })
  const currentDaemonBuild =
    daemonBuild.computerId === computerId ? daemonBuild : { state: 'loading' as const }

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
        setCentralError('Computer 不存在')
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
        <PageHeader title="电脑" backButton />
        <p className="p-4 text-sm text-muted-foreground">正在读取中心信息…</p>
      </PageLayout>
    )
  }

  if (!computer) {
    return (
      <PageLayout>
        <PageHeader title="电脑" backButton />
        <div className="space-y-3 p-4">
          <p>{centralError ?? 'Computer 不存在'}</p>
          <Button variant="outline" onClick={() => void loadCentral()}>
            重试中心信息
          </Button>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title={computer.name}
        backButton
        rightAction={
          !deleted && (
            <Button
              size="icon"
              variant="ghost"
              aria-label="刷新实时状态"
              disabled={health?.loading}
              onClick={() => void refreshAll()}
            >
              <RefreshCw size={18} className={health?.loading ? 'animate-spin' : undefined} />
            </Button>
          )
        }
      />
      <div className="flex-1 space-y-4 overflow-auto p-4">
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

        <section className="rounded-xl border p-4">
          <h2 className="font-medium">中心信息</h2>
          <p className="mt-2 text-xs text-muted-foreground">ID</p>
          <p className="break-all font-mono text-sm">{computer.id}</p>
          {!deleted && (
            <div className="mt-3 flex gap-2">
              <Input
                aria-label="显示名称"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <Button variant="outline" disabled={!name.trim()} onClick={() => void rename()}>
                保存名称
              </Button>
            </div>
          )}
        </section>

        {!deleted && (
          <>
            <section className="rounded-xl border p-4">
              <h2 className="font-medium">Daemon 构建</h2>
              <p className="mt-2 break-all font-mono text-sm text-muted-foreground">
                {currentDaemonBuild.state === 'loading'
                  ? '正在读取…'
                  : currentDaemonBuild.state === 'unavailable'
                    ? '不可获取'
                    : (currentDaemonBuild.buildId ?? '开发构建')}
              </p>
            </section>

            <section className="overflow-hidden rounded-xl border">
              <div className="flex items-center justify-between border-b px-4 py-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="font-medium">资源状态</h2>
                    <span className="text-xs text-muted-foreground">
                      {health?.loading
                        ? '检测中…'
                        : !health || health.reachability === 'unknown'
                          ? '未检测'
                          : health.reachability === 'online'
                            ? '在线'
                            : health.reachability === 'offline'
                              ? '离线'
                              : '状态异常'}
                    </span>
                  </div>
                  {health?.fetchedAt !== null && health?.fetchedAt !== undefined && (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {health.error ? '上次更新于' : '更新于'}{' '}
                      {formatAgo(Date.now() - health.fetchedAt)}
                    </p>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="刷新实时资源"
                  disabled={health?.loading}
                  onClick={() => computerId !== undefined && void refreshComputerHealth(computerId)}
                >
                  <RefreshCw size={14} />
                </Button>
              </div>
              {health?.error && (
                <p className="px-4 pt-3 text-sm text-destructive">{health.error}</p>
              )}
              {!health?.resource && health?.loading && (
                <p className="p-4 text-sm text-muted-foreground">正在刷新…</p>
              )}
              {!health?.resource && !health?.loading && !health?.error && (
                <p className="p-4 text-sm text-muted-foreground">暂无资源数据</p>
              )}
              {health?.resource && (
                <ResourceSnapshot
                  resource={health.resource}
                  lastKnown={Boolean(health.error || connectionStatus !== 'connected')}
                  closingSessionId={closingSessionId}
                  runtimeInfos={runtimeInfos}
                  onOpenSession={(taskId, sessionId) =>
                    navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
                  }
                  onCloseSession={(sessionId) => void closeSession(sessionId)}
                />
              )}
            </section>

            <section className="overflow-hidden rounded-xl border">
              <div className="flex items-center justify-between border-b px-4 py-3">
                <h2 className="font-medium">Runtime 信息</h2>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="重试 Runtime 信息"
                  disabled={runtimeLoading}
                  onClick={() =>
                    computerId !== undefined && void fetchRuntimeInfos(computerId, { force: true })
                  }
                >
                  <RefreshCw size={14} />
                </Button>
              </div>
              <div className="p-4">
                {runtimeError && <p className="mb-3 text-sm text-destructive">{runtimeError}</p>}
                {runtimeLoading && !runtimeInfos ? (
                  <p className="text-sm text-muted-foreground">正在刷新…</p>
                ) : (
                  <RuntimeSnapshot runtimeInfos={runtimeInfos ?? []} />
                )}
              </div>
            </section>

            <Button variant="destructive" className="w-full" onClick={() => void remove()}>
              删除电脑
            </Button>
          </>
        )}
      </div>
    </PageLayout>
  )
}

function ResourceSnapshot({
  resource,
  lastKnown,
  closingSessionId,
  runtimeInfos,
  onOpenSession,
  onCloseSession,
}: {
  resource: ComputerResource
  lastKnown: boolean
  closingSessionId: number | null
  runtimeInfos?: RuntimeInfo[]
  onOpenSession(taskId: number, sessionId: number): void
  onCloseSession(sessionId: number): void
}) {
  const sessions = sortSessions(resource.sessions)
  const health = deriveHealth(resource)
  const tasks = useTaskStore((state) => state.tasks)
  const repos = useRepoStore((state) => state.repos)
  const agents = useAgentStore((state) => state.agents)
  return (
    <div>
      <HealthBanner
        level={health.level}
        text={lastKnown ? `上次状态：${health.text}` : health.text}
      />
      <p className="sr-only">活跃会话 {resource.activeSessionCount}</p>
      <div className="divide-y divide-border">
        <div className="flex items-center gap-3 px-4 py-3">
          <Gauge size={18} className="text-muted-foreground" />
          <span className="text-[15px] text-foreground/70">系统压力</span>
          <div className="ml-auto flex gap-3">
            <PsiPill label="内存" level={resource.guard.psi.memory} />
            <PsiPill label="IO" level={resource.guard.psi.io} />
          </div>
        </div>
        <InfoRow
          icon={Cpu}
          label="配额"
          value={`CPU ${formatCores(resource.guard.limits.cpuCores)} 核 · 内存 ${formatBytes(resource.guard.limits.memoryHighBytes)}/${formatBytes(resource.guard.limits.memoryMaxBytes)}`}
        />
        <InfoRow
          icon={Server}
          label="磁盘"
          value={
            resource.disk.status === 'unavailable'
              ? `不可读取：${resource.disk.error}`
              : `${resource.disk.usedPercent}% 已用 · 可用 ${formatBytes(resource.disk.availableBytes)}`
          }
        />
        <InfoRow
          icon={Gauge}
          label="BTRFS 元数据"
          value={btrfsHealthSummary(resource.btrfs.health)}
        />
        <InfoRow
          icon={Layers}
          label="BTRFS 子卷"
          value={btrfsSubvolumeSummary(resource.btrfs.subvolumes)}
        />
        <InfoRow
          icon={Layers}
          label="CPU 温度"
          value={cpuTemperatureSummary(resource.thermal.sensors)}
        />
        <InfoRow icon={Layers} label="活跃会话" value={String(resource.activeSessionCount)} />
      </div>
      <ThermalSection sensors={resource.thermal.sensors} />
      <div className="border-t px-4 py-3 text-sm font-medium">会话 · {sessions.length} 个</div>
      {sessions.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-muted-foreground">当前没有活跃会话</p>
      ) : (
        <div className="divide-y border-t">
          {sessions.map((session) => {
            const task = tasks[session.taskId]
            const repoName = task ? repos.find((repo) => repo.id === task.repoId)?.name : undefined
            const agentName = agents.find((agent) => agent.id === session.agentId)?.name
            return (
              <SessionResourceRow
                key={session.sessionId}
                session={session}
                taskTitle={task?.title}
                taskReference={formatTaskReference(session.taskId, repoName)}
                agentName={agentName}
                closing={closingSessionId === session.sessionId}
                runtimeInfos={runtimeInfos}
                onClick={() => onOpenSession(session.taskId, session.sessionId)}
                onClose={() => onCloseSession(session.sessionId)}
              />
            )
          })}
        </div>
      )}
      {resource.isolation === 'cgroup' && (
        <>
          <div className="border-t px-4 py-3 text-sm font-medium">
            Heavy 任务 · {resource.heavyWorkloads.length} 个
          </div>
          {resource.heavyWorkloads.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-muted-foreground">当前没有 Heavy 任务</p>
          ) : (
            <div className="divide-y border-t">
              {resource.heavyWorkloads.map((workload) => (
                <HeavyResourceRow key={workload.name} workload={workload} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function RuntimeSnapshot({ runtimeInfos }: { runtimeInfos: RuntimeInfo[] }) {
  if (runtimeInfos.length === 0) {
    return <p className="text-sm text-muted-foreground">未注册 Runtime</p>
  }
  return (
    <div className="divide-y">
      {runtimeInfos.map((info) => (
        <div
          key={info.type}
          className="flex items-center justify-between py-2 first:pt-0 last:pb-0"
        >
          <div>
            <p className="font-medium">{info.name}</p>
            <p className="text-xs text-muted-foreground">{info.type}</p>
          </div>
          <span className="text-sm text-muted-foreground">
            {info.availability === 'unavailable'
              ? (info.unavailableReason ?? '不可用')
              : info.version
                ? `v${info.version}`
                : '可用'}
          </span>
        </div>
      ))}
    </div>
  )
}
