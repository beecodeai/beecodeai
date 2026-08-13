import { Cpu, Gauge, Layers, RefreshCw, Server } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import type {
  Computer,
  ComputerResource,
  ComputerRuntimeInfo,
  ComputerStatus,
} from '@/lib/schemas/computers-rest'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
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
import { cpuTemperatureSummary, ThermalSection } from './thermal-section'

type RealtimeResult<T> = {
  value: T | null
  error: string | null
  fetchedAt: number | null
  loading: boolean
}

const emptyRealtime = <T,>(): RealtimeResult<T> => ({
  value: null,
  error: null,
  fetchedAt: null,
  loading: false,
})

function errorCode(error: unknown): string | undefined {
  if (isSdkError(error)) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code)
  }
  return undefined
}

function errorMessage(error: unknown, fallback: string): string {
  const code = errorCode(error)
  if (code) {
    if (code === 'ComputerOffline') return '电脑离线'
    if (code === 'RuntimeUnavailable') return 'Runtime 信息当前不可用'
    if (code === 'OutcomeUnknown' || code === 'Timeout') {
      return '操作结果未知，已重新读取中心事实，请确认后再操作'
    }
  }
  return error instanceof Error ? error.message : fallback
}

function fetchedAtLabel(fetchedAt: number | null): string {
  return fetchedAt === null ? '' : `更新于 ${formatAgo(Date.now() - fetchedAt)}`
}

export function ComputerDetail() {
  const { computerId = '' } = useParams()
  const existing = useComputerStore((state) =>
    state.computers.find((item) => item.id === computerId),
  )
  const [computer, setComputer] = useState<Computer | null>(existing ?? null)
  const [name, setName] = useState(existing?.display_name ?? '')
  const [centralLoading, setCentralLoading] = useState(!existing)
  const [centralError, setCentralError] = useState<string | null>(null)
  const [status, setStatus] = useState<RealtimeResult<ComputerStatus>>(emptyRealtime())
  const [resource, setResource] = useState<RealtimeResult<ComputerResource>>(emptyRealtime())
  const [runtime, setRuntime] = useState<RealtimeResult<ComputerRuntimeInfo>>(emptyRealtime())
  const [deletedCommitted, setDeletedCommitted] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)

  const loadCentral = useCallback(async (): Promise<Computer | null> => {
    const client = getClient()
    if (!client) return null
    setCentralLoading(true)
    setCentralError(null)
    try {
      const value = await client.computer.get({ id: computerId })
      setComputer(value)
      setName(value.display_name)
      return value
    } catch (error) {
      if (isSdkError(error) && error.code === 'ComputerNotFound') {
        setComputer(null)
        setCentralError('Computer 不存在')
      } else {
        setCentralError(errorMessage(error, '中心信息不可用'))
      }
      return null
    } finally {
      setCentralLoading(false)
    }
  }, [computerId])

  const loadStatus = useCallback(async () => {
    const client = getClient()
    if (!client) return
    setStatus({ value: null, error: null, fetchedAt: null, loading: true })
    try {
      const value = await client.computer.status({ computer_id: computerId })
      setStatus({ value, error: null, fetchedAt: Date.now(), loading: false })
    } catch (error) {
      setStatus({
        value: null,
        error: errorMessage(error, '状态不可用'),
        fetchedAt: Date.now(),
        loading: false,
      })
    }
  }, [computerId])

  const loadResource = useCallback(async () => {
    const client = getClient()
    if (!client) return
    setResource({ value: null, error: null, fetchedAt: null, loading: true })
    try {
      const value = await client.computer.resource({
        computer_id: computerId,
        include_btrfs: true,
      })
      setResource({ value, error: null, fetchedAt: Date.now(), loading: false })
    } catch (error) {
      setResource({
        value: null,
        error: errorMessage(error, '资源不可用'),
        fetchedAt: Date.now(),
        loading: false,
      })
    }
  }, [computerId])

  const loadRuntime = useCallback(async () => {
    const client = getClient()
    if (!client) return
    setRuntime({ value: null, error: null, fetchedAt: null, loading: true })
    try {
      const value = await client.computer.runtime_info({ computer_id: computerId })
      setRuntime({ value, error: null, fetchedAt: Date.now(), loading: false })
    } catch (error) {
      setRuntime({
        value: null,
        error: errorMessage(error, 'Runtime 信息不可用'),
        fetchedAt: Date.now(),
        loading: false,
      })
    }
  }, [computerId])

  const loadRealtime = useCallback(async () => {
    await Promise.all([loadStatus(), loadResource(), loadRuntime()])
  }, [loadResource, loadRuntime, loadStatus])

  useEffect(() => {
    let active = true
    void (async () => {
      const central = await loadCentral()
      if (active && central?.deleted_at === null) await loadRealtime()
    })()
    return () => {
      active = false
    }
  }, [loadCentral, loadRealtime])

  const deleted = computer?.deleted_at !== null && computer !== null

  async function refreshAll() {
    const central = await loadCentral()
    if (central?.deleted_at === null) await loadRealtime()
  }

  async function rename() {
    if (!name.trim()) return
    setMutationError(null)
    try {
      await useComputerStore.getState().renameComputer(computerId, name)
      const actual = await loadCentral()
      if (actual) toast.success('名称已更新')
    } catch (error) {
      const text = errorMessage(error, '重命名失败')
      setMutationError(text)
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        await loadCentral()
      }
    }
  }

  async function remove() {
    if (!window.confirm('删除这台电脑？中心删除会结束其未完成 Session。')) return
    setMutationError(null)
    try {
      await useComputerStore.getState().deleteComputer(computerId)
      setDeletedCommitted(true)
      setComputer((value) => (value ? { ...value, deleted_at: Date.now() } : value))
    } catch (error) {
      const text = errorMessage(error, '删除失败')
      setMutationError(text)
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        const actual = await loadCentral()
        if (actual?.deleted_at !== null) setDeletedCommitted(true)
      }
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
        title={computer.display_name}
        backButton
        rightAction={
          !deleted && (
            <Button
              size="icon"
              variant="ghost"
              aria-label="刷新实时状态"
              onClick={() => void refreshAll()}
            >
              <RefreshCw size={18} />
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
          <p className="mt-2 text-xs text-muted-foreground">{computer.id}</p>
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
            <RealtimeSection
              title="实时状态"
              result={status}
              retryLabel="重试实时状态"
              onRetry={loadStatus}
            >
              {status.value && <p className="text-emerald-600">在线</p>}
            </RealtimeSection>

            <RealtimeSection
              title="实时资源"
              result={resource}
              retryLabel="重试实时资源"
              onRetry={loadResource}
            >
              {resource.value && <ResourceSnapshot resource={resource.value} />}
            </RealtimeSection>

            <RealtimeSection
              title="Runtime 信息"
              result={runtime}
              retryLabel="重试 Runtime 信息"
              onRetry={loadRuntime}
            >
              {runtime.value && <RuntimeSnapshot runtime={runtime.value} />}
            </RealtimeSection>

            <Button variant="destructive" className="w-full" onClick={() => void remove()}>
              删除电脑
            </Button>
          </>
        )}
      </div>
    </PageLayout>
  )
}

function RealtimeSection<T>({
  title,
  result,
  retryLabel,
  onRetry,
  children,
}: {
  title: string
  result: RealtimeResult<T>
  retryLabel: string
  onRetry(): Promise<void>
  children: React.ReactNode
}) {
  return (
    <section className="overflow-hidden rounded-xl border">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div>
          <h2 className="font-medium">{title}</h2>
          {result.fetchedAt !== null && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {fetchedAtLabel(result.fetchedAt)}
            </p>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-label={retryLabel}
          disabled={result.loading}
          onClick={() => void onRetry()}
        >
          <RefreshCw size={14} />
        </Button>
      </div>
      <div className="p-4">
        {result.loading ? (
          <p className="text-sm text-muted-foreground">正在刷新…</p>
        ) : result.error ? (
          <p className="text-sm text-destructive">{result.error}</p>
        ) : (
          children
        )}
      </div>
    </section>
  )
}

function ResourceSnapshot({ resource }: { resource: ComputerResource }) {
  const health = deriveHealth(resource)
  const sessions = sortSessions(resource.sessions)
  return (
    <div className="-m-4">
      <HealthBanner level={health.level} text={health.text} />
      <p className="sr-only">活跃会话 {resource.active_session_count}</p>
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
          value={`CPU ${formatCores(resource.guard.limits.cpu_cores)} 核 · 内存 ${formatBytes(resource.guard.limits.memory_high_bytes)}/${formatBytes(resource.guard.limits.memory_max_bytes)}`}
        />
        <InfoRow
          icon={Server}
          label="磁盘"
          value={
            resource.disk.status === 'unavailable'
              ? `不可读取：${resource.disk.error}`
              : `${resource.disk.used_percent}% 已用 · 可用 ${formatBytes(resource.disk.available_bytes)}`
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
        <InfoRow icon={Layers} label="活跃会话" value={String(resource.active_session_count)} />
      </div>
      <ThermalSection sensors={resource.thermal.sensors} />
      <div className="border-t px-4 py-3 text-sm font-medium">会话 · {sessions.length} 个</div>
      {sessions.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-muted-foreground">当前没有活跃会话</p>
      ) : (
        <div className="divide-y border-t">
          {sessions.map((session) => (
            <div key={session.session_id} className="px-4 py-3 text-sm">
              <p className="font-medium">{session.task_title ?? session.task_id}</p>
              <p className="text-xs text-muted-foreground">
                {session.agent_display_name ?? session.agent_id} · {session.runtime_type} · 内存{' '}
                {formatBytes(session.memory.current_bytes)}
              </p>
            </div>
          ))}
        </div>
      )}
      {resource.isolation === 'cgroup' && (
        <>
          <div className="border-t px-4 py-3 text-sm font-medium">
            Heavy 任务 · {resource.heavy_workloads.length} 个
          </div>
          {resource.heavy_workloads.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-muted-foreground">当前没有 Heavy 任务</p>
          ) : (
            <div className="divide-y border-t">
              {resource.heavy_workloads.map((workload) => (
                <HeavyResourceRow key={workload.name} workload={workload} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function RuntimeSnapshot({ runtime }: { runtime: ComputerRuntimeInfo }) {
  if (runtime.runtime_infos.length === 0) {
    return <p className="text-sm text-muted-foreground">未注册 Runtime</p>
  }
  return (
    <div className="divide-y">
      {runtime.runtime_infos.map((info) => (
        <div
          key={info.type}
          className="flex items-center justify-between py-2 first:pt-0 last:pb-0"
        >
          <div>
            <p className="font-medium">{info.name}</p>
            <p className="text-xs text-muted-foreground">{info.type}</p>
          </div>
          <span className="text-sm text-muted-foreground">
            {info.version ? `v${info.version}` : info.registered ? '已注册' : '未注册'}
          </span>
        </div>
      ))}
    </div>
  )
}
