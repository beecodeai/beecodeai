/**
 * 系统页
 *
 * 展示 daemon cgroup 资源管控：整体健康 + daemon 级压力/配额 +
 * 各活跃会话的 CPU/内存/IO/进程 + 隔离/熔断状态 + 一键关闭释放。
 *
 * 数据为按需快照（打开拉一次 + 手动刷新，不做网络轮询）；
 * 顶部标注"更新于 X"提示时效，真正的实时兜底是后端自动熔断。
 */

import {
  ChevronDown,
  ChevronRight,
  Cpu,
  Gauge,
  Layers,
  Loader2,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  Thermometer,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { DaemonResource, ThermalSensor } from '@/lib/sdk/modules/daemon'
import { getClient } from '@/services/agent-client'
import { useDaemonStore } from '@/services/daemon-store'
import { HeavyResourceRow } from './heavy-resource-row'
import { HealthBanner, InfoRow, PsiPill } from './overview'
import {
  btrfsHealthSummary,
  btrfsSubvolumeSummary,
  deriveHealth,
  formatAgo,
  formatBytes,
  formatCores,
  formatTemperature,
  formatUptime,
  sortSessions,
} from './resource-format'
import { SessionResourceRow } from './session-resource-row'

export function DaemonPage() {
  const navigate = useNavigate()
  const daemonInfo = useDaemonStore((s) => s.daemonInfo)
  const [resource, setResource] = useState<DaemonResource | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [showInfo, setShowInfo] = useState(true)
  const [closingSessions, setClosingSessions] = useState<Set<string>>(new Set())
  const [fetchedAt, setFetchedAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  const fetchResource = useCallback(async () => {
    setError(null)
    const client = getClient()
    if (!client) {
      setError('未连接 daemon')
      return
    }
    setResource(await client.daemon.resource({ includeBtrfs: true }))
    setFetchedAt(Date.now())
  }, [])

  // 初次加载：拉 resource，不做网络轮询（daemonInfo 由启动时 daemonStore 加载）
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        await fetchResource()
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : '获取资源失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    // 仅刷新"更新于 X"相对时间标签，不拉数据
    const ticker = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      cancelled = true
      clearInterval(ticker)
    }
  }, [fetchResource])

  const handleRefresh = useCallback(() => {
    setNow(Date.now())
    useDaemonStore.getState().fetchDaemonInfo()
    void fetchResource().catch((e) => setError(e instanceof Error ? e.message : '刷新失败'))
  }, [fetchResource])

  async function handleCloseSession(sessionId: string) {
    if (!window.confirm('关闭会话？将优雅停止并强制释放其占用的 CPU/内存/进程。')) return
    setClosingSessions((prev) => new Set(prev).add(sessionId))
    try {
      const client = getClient()
      if (!client) {
        toast.error('未连接 daemon')
        return
      }
      await client.session.close({ id: sessionId })
      toast.success('会话已关闭')
      await fetchResource()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '关闭失败')
    } finally {
      setClosingSessions((prev) => {
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }

  const health = resource ? deriveHealth(resource) : null
  const sessions = resource ? sortSessions(resource.sessions) : []

  return (
    <PageLayout>
      <PageHeader title="系统" backButton />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && (
          <div className="flex min-h-[40vh] items-center justify-center">
            <Loader2 size={24} className="animate-spin text-muted-foreground" />
          </div>
        )}

        {!loading && error && (
          <div className="flex min-h-[40vh] flex-col items-center justify-center gap-3 px-6">
            <p className="text-sm text-muted-foreground">{error}</p>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLoading(true)
                void fetchResource().finally(() => setLoading(false))
              }}
            >
              重试
            </Button>
          </div>
        )}

        {!loading && !error && resource && health && (
          <div className="animate-page-enter">
            {/* ── 健康横幅 ── */}
            <HealthBanner level={health.level} text={health.text} />

            {/* ── daemon 概览 ── */}
            <div className="divide-y divide-border">
              <InfoRow
                icon={resource.isolation === 'cgroup' ? ShieldCheck : Server}
                label="隔离"
                value={resource.isolation === 'cgroup' ? 'cgroup 隔离生效' : '未启用 cgroup 隔离'}
              />
              <div className="flex items-center gap-3 px-4 py-3">
                <Gauge size={18} className="shrink-0 text-muted-foreground" />
                <span className="shrink-0 text-[15px] text-foreground/70">系统压力</span>
                <div className="flex flex-1 items-center justify-end gap-3">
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
                icon={Thermometer}
                label="CPU 温度"
                value={cpuTemperatureSummary(resource.thermal.sensors)}
              />
              <InfoRow
                icon={Layers}
                label="活跃会话"
                value={String(resource.active_session_count)}
              />
            </div>

            {/* 快照时效 + 刷新 */}
            <div className="flex items-center justify-between px-4 py-2">
              <span className="text-xs text-muted-foreground">
                {fetchedAt > 0 ? `更新于 ${formatAgo(now - fetchedAt)}` : ''}
              </span>
              <Button variant="ghost" size="sm" onClick={handleRefresh}>
                <RefreshCw size={14} className="mr-1.5" />
                刷新
              </Button>
            </div>

            <div className="h-2 bg-muted" />

            <ThermalSection sensors={resource.thermal.sensors} />

            <div className="h-2 bg-muted" />

            {/* ── 会话资源列表 ── */}
            <div className="border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold text-foreground">
                会话 · {sessions.length} 个 · 按内存降序
              </h2>
            </div>
            {sessions.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                当前没有活跃会话
              </p>
            ) : (
              <div className="divide-y divide-border">
                {sessions.map((s) => (
                  <SessionResourceRow
                    key={s.session_id}
                    session={s}
                    closing={closingSessions.has(s.session_id)}
                    onClose={() => handleCloseSession(s.session_id)}
                    onClick={() => navigate(`/home/tasks/${s.task_id}`)}
                    runtimeInfos={daemonInfo?.runtimeInfos}
                  />
                ))}
              </div>
            )}

            <div className="h-2 bg-muted" />

            {/* ── Heavy 任务资源列表 ── */}
            {resource.isolation === 'cgroup' && (
              <>
                <div className="border-b border-border px-4 py-3">
                  <h2 className="text-sm font-semibold text-foreground">
                    Heavy 任务 · {resource.heavy_workloads.length} 个
                  </h2>
                </div>
                {resource.heavy_workloads.length === 0 ? (
                  <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                    当前没有 Heavy 任务
                  </p>
                ) : (
                  <div className="divide-y divide-border">
                    {resource.heavy_workloads.map((w) => (
                      <HeavyResourceRow key={w.name} workload={w} />
                    ))}
                  </div>
                )}
                <div className="h-2 bg-muted" />
              </>
            )}

            {/* ── Daemon 信息（折叠） ── */}
            {daemonInfo && (
              <>
                <button
                  type="button"
                  onClick={() => setShowInfo(!showInfo)}
                  className="flex w-full items-center gap-2 border-b border-border px-4 py-3 text-left"
                >
                  {showInfo ? (
                    <ChevronDown size={16} className="text-muted-foreground" />
                  ) : (
                    <ChevronRight size={16} className="text-muted-foreground" />
                  )}
                  <h2 className="text-sm font-semibold text-foreground">Daemon 信息</h2>
                </button>
                {showInfo && (
                  <div className="divide-y divide-border">
                    <InfoRow icon={Server} label="版本" value={daemonInfo.version} />
                    <InfoRow icon={Cpu} label="运行时长" value={formatUptime(daemonInfo.uptime)} />
                    <InfoRow icon={Terminal} label="PID" value={String(daemonInfo.pid)} />
                    <InfoRow icon={Terminal} label="Node.js" value={daemonInfo.nodeVersion} />
                    <InfoRow
                      icon={Cpu}
                      label="CPU 总量"
                      value={`${daemonInfo.system.cpuCores} 核`}
                    />
                    <InfoRow
                      icon={Server}
                      label="内存总量"
                      value={formatBytes(daemonInfo.system.memoryTotalBytes)}
                    />
                    <InfoRow
                      icon={Server}
                      label="磁盘总量"
                      value={
                        daemonInfo.system.diskTotalBytes === null
                          ? '不可读取'
                          : formatBytes(daemonInfo.system.diskTotalBytes)
                      }
                    />
                    {daemonInfo.runtimeInfos
                      .filter((r) => r.registered)
                      .map((r) => (
                        <InfoRow
                          key={r.type}
                          icon={Layers}
                          label={r.name}
                          value={r.version ? `v${r.version}` : '(版本未知)'}
                        />
                      ))}
                    {daemonInfo.runtimeInfos.filter((r) => r.registered).length === 0 && (
                      <InfoRow icon={Layers} label="Runtime" value="(无)" />
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

export function ThermalSection({ sensors }: { sensors: ThermalSensor[] }) {
  return (
    <>
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold text-foreground">温度 · {sensors.length} 项</h2>
      </div>
      {sensors.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">设备未提供温度传感器</p>
      ) : (
        <div className="divide-y divide-border">
          {sensors.map((sensor) => (
            <div
              className="flex items-center gap-3 px-4 py-3"
              key={`${sensor.source}:${sensor.id}`}
            >
              <Thermometer className={thermalColor(sensor.status)} size={18} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] text-foreground">{thermalLabel(sensor)}</p>
                <p className="text-xs text-muted-foreground">
                  {sensor.error ??
                    `预警 ${formatTemperature(sensor.warning_millicelsius)} · 高温 ${formatTemperature(sensor.critical_millicelsius)}`}
                </p>
              </div>
              <span className={`shrink-0 font-mono text-sm ${thermalColor(sensor.status)}`}>
                {formatTemperature(sensor.input_millicelsius)}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

export function cpuTemperatureSummary(sensors: ThermalSensor[]): string {
  const sensor = sensors.find((entry) => entry.category === 'cpu')
  if (!sensor) return '设备未提供'
  return `${formatTemperature(sensor.input_millicelsius)} · ${thermalStatusLabel(sensor.status)}`
}

export function thermalLabel(sensor: ThermalSensor): string {
  const category = {
    cpu: 'CPU',
    'gpu-edge': 'GPU',
    'gpu-hotspot': 'GPU Hotspot',
    nvme: 'NVMe',
    memory: '内存',
    ethernet: '有线网卡',
    wifi: 'Wi-Fi',
    board: '主板',
    peripheral: '外设',
  }[sensor.category]
  return sensor.label === sensor.driver ? category : `${category} · ${sensor.label}`
}

function thermalStatusLabel(status: ThermalSensor['status']): string {
  if (status === 'unknown') return '读取失败'
  if (status === 'critical') return '高温'
  if (status === 'warning') return '预警'
  return '正常'
}

function thermalColor(status: ThermalSensor['status']): string {
  if (status === 'unknown') return 'text-muted-foreground'
  if (status === 'critical') return 'text-destructive'
  if (status === 'warning') return 'text-yellow-600'
  return 'text-emerald-600'
}
