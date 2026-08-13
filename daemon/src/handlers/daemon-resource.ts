/**
 * Daemon 资源 handler
 *
 * POST /api/daemon/resource — 查询 daemon 资源状态（全局 + per-session）
 */

import { parseInbound } from '../api-helpers'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { listUnfinishedSessions } from '../db/sessions'
import { getTask, listExpiredClosedTaskIds } from '../db/tasks'
import {
  getDaemonCpuQuotaPercent,
  getDaemonMemoryHighPercent,
  getDaemonMemoryMaxPercent,
  getIdleTimeoutMs,
  getSessionMemoryMaxOfDaemonPercent,
  getTaskDataTtlMs,
} from '../env-config'
import { getBtrfsHealthService } from '../resources/btrfs-health'
import { getBtrfsSubvolumeInventoryService } from '../resources/btrfs-subvolumes'
import { DiskCapacityUnavailableError, getDiskCapacityService } from '../resources/disk-capacity'
import { readHeavyWorkloadStats } from '../resources/heavy-stats'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { getResourceMonitor } from '../resources/resource-monitor-singleton'
import { computeCpuMax, getSystemInfo } from '../resources/system-info'
import { collectThermalSensors } from '../resources/thermal'
import type { RpcHandler } from '../rpc'
import { DaemonResourceParamsSchema } from '../schemas/wire-inbound/daemon'
import type { DaemonResourceOut, HeavyWorkloadOut } from '../schemas/wire-outbound/daemon-resource'
import { DaemonResourceSchema } from '../schemas/wire-outbound/daemon-resource'

/** PSI 健康态映射：ResourceMonitor 内部状态 → wire 三档 */
function mapPsiLevel(level: string): 'ok' | 'warning' | 'critical' {
  if (level === 'error') return 'critical'
  if (level === 'unknown') return 'warning'
  return 'ok'
}

export const handleDaemonResource: RpcHandler<Record<string, unknown>, DaemonResourceOut> = async (
  ctx,
  rawParams,
) => {
  const params = parseInbound('daemon/runtime/resource', DaemonResourceParamsSchema, rawParams)
  const resourceGuard = getResourceGuard()
  const resourceMonitor = getResourceMonitor()
  const capabilities = resourceGuard.getCapabilities()
  const psiHealth = resourceMonitor?.getPsiHealth() ?? {
    memory: 'unknown' as const,
    io: 'unknown' as const,
    path: '',
  }

  let disk: unknown
  try {
    disk = await getDiskCapacityService().read()
  } catch (error) {
    if (!(error instanceof DiskCapacityUnavailableError)) throw error
    disk = {
      status: 'unavailable',
      path: '',
      error: error.message,
    }
  }

  const thermal = { sensors: await collectThermalSensors() }

  const db = getDatabase()
  let btrfs: DaemonResourceOut['btrfs'] = {
    health: { status: 'unavailable', path: '', error: 'BTRFS query not requested' },
    subvolumes: { status: 'unavailable', error: 'BTRFS query not requested' },
  }
  if (params.include_btrfs) {
    const health = await getBtrfsHealthService().read()
    const taskDataTtlMs = getTaskDataTtlMs()
    const expiredClosedTaskIds = new Set(
      taskDataTtlMs > 0 ? listExpiredClosedTaskIds(db, Date.now() - taskDataTtlMs) : [],
    )
    const subvolumes =
      health.status === 'not_btrfs'
        ? { status: 'unavailable' as const, error: 'Task storage is not on BTRFS' }
        : await getBtrfsSubvolumeInventoryService().read(expiredClosedTaskIds)
    btrfs = { health, subvolumes }
  }

  const sysInfo = await getSystemInfo()
  const daemonCpuQuota = getDaemonCpuQuotaPercent()
  const daemonMemHigh = getDaemonMemoryHighPercent()
  const daemonMemMax = getDaemonMemoryMaxPercent()

  const cpuMaxStr = computeCpuMax(daemonCpuQuota, sysInfo.cpuCores)
  const cpuQuotaMatch = cpuMaxStr.split(' ')
  const cpuCores =
    cpuMaxStr === 'max' ? sysInfo.cpuCores : Number(cpuQuotaMatch[0]) / Number(cpuQuotaMatch[1])

  const isolation: 'cgroup' | 'noop' = capabilities.resourceStats ? 'cgroup' : 'noop'
  // 'cgroup-ready' means working normally → null；others are the actual reason
  const rawReason = resourceGuard.fallbackReason
  const fallbackReason: string | null = rawReason && rawReason !== 'cgroup-ready' ? rawReason : null

  const unfinishedSessions = listUnfinishedSessions(db)

  // per-session memory max (same formula as ResourceGuard.writeDefaultLimits)
  const sessionMemMaxPercent = (daemonMemMax * getSessionMemoryMaxOfDaemonPercent()) / 100
  const sessionMemMaxBytes = Math.floor(sysInfo.memTotalBytes * (sessionMemMaxPercent / 100))

  const sessionMeta = new Map<string, { taskId: string; agentId: string; runtimeType: string }>()
  for (const s of unfinishedSessions) {
    sessionMeta.set(s.id, {
      taskId: s.task_id,
      agentId: s.agent_id,
      runtimeType: s.runtime_type,
    })
  }

  const snapshots = resourceMonitor
    ? await resourceMonitor.freezeSnapshot()
    : { activeSessionCount: 0, sessions: [] }

  const now = Date.now()
  const idleTimeoutMs = getIdleTimeoutMs()
  const sessions = snapshots.sessions.map((s) => {
    const meta = sessionMeta.get(s.sessionId)
    const entry = ctx.registry.get(s.sessionId)
    const task = meta ? getTask(db, meta.taskId) : null
    const agent = meta ? getAgent(db, meta.agentId) : null

    return {
      session_id: s.sessionId,
      task_id: meta?.taskId ?? '',
      agent_id: meta?.agentId ?? '',
      runtime_type: meta?.runtimeType ?? '',
      task_title: task?.title ?? null,
      agent_display_name: agent?.display_name ?? null,
      isolation: capabilities.resourceStats ? ('cgroup' as const) : ('noop' as const),
      cpu: {
        cores: s.cpuCores,
        quota_cores: s.cpuQuotaCores,
        throttle_ratio: s.cpuThrottleRatio,
      },
      memory: {
        current_bytes: s.memoryCurrentBytes,
        peak_bytes: s.memoryPeakBytes,
        max_bytes: sessionMemMaxBytes,
        oom_killed: s.memoryOomKills > 0,
      },
      io: {
        read_bps: s.ioReadBps,
        write_bps: s.ioWriteBps,
      },
      pids: {
        current: s.pidsCurrent,
        max: s.pidsMax,
      },
      breaker: {
        state: s.breaker.state,
        dimension: s.breaker.dimension ?? null,
        since: s.breaker.since ?? null,
      },
      activity: {
        status: entry?.status ?? null,
        runtime_output_age_ms:
          entry && entry.lastRuntimeOutputAt > 0 ? now - entry.lastRuntimeOutputAt : null,
        turn_age_ms: entry?.lastTurnAt ? now - entry.lastTurnAt : null,
        idle_deadline_ms:
          entry?.status === 'idle' && idleTimeoutMs > 0 ? entry.lastActiveAt + idleTimeoutMs : null,
      },
    }
  })

  // 读取 heavy workload 状态（cgroup 隔离生效时）
  const heavyWorkloads: HeavyWorkloadOut[] = []
  if (isolation === 'cgroup') {
    try {
      const stats = await readHeavyWorkloadStats(resourceGuard.heavyRootPath)
      for (const w of stats) {
        heavyWorkloads.push({
          name: w.name,
          alive: w.alive,
          pids_current: w.pids_current,
          pids_max: w.pids_max,
          memory: {
            current_bytes: w.memory.current_bytes,
            peak_bytes: w.memory.peak_bytes,
            max_bytes: w.memory.max_bytes,
            oom_killed: w.memory.oom_killed,
          },
          cpu: {
            cores: w.cpu.cores,
            throttle_ratio: w.cpu.throttle_ratio,
          },
          io: {
            read_bps: w.io.read_bps,
            write_bps: w.io.write_bps,
          },
        })
      }
    } catch (e) {
      console.warn(
        `[daemon-resource] readHeavyWorkloadStats failed: ${(e as Error).message ?? String(e)}`,
      )
    }
  }

  return DaemonResourceSchema.parse({
    isolation,
    fallback_reason: fallbackReason,
    guard: {
      psi: {
        memory: mapPsiLevel(psiHealth.memory),
        io: mapPsiLevel(psiHealth.io),
      },
      limits: {
        cpu_cores: cpuCores,
        memory_high_bytes: Math.floor(sysInfo.memTotalBytes * (daemonMemHigh / 100)),
        memory_max_bytes: Math.floor(sysInfo.memTotalBytes * (daemonMemMax / 100)),
      },
    },
    disk,
    btrfs,
    thermal,
    active_session_count: snapshots.activeSessionCount,
    sessions,
    heavy_workloads: heavyWorkloads,
  })
}
