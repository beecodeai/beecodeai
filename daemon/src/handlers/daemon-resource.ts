/**
 * Daemon 资源 handler
 *
 * POST /api/daemon/resource — 查询 daemon 资源状态（全局 + per-session）
 */

import { parseInbound } from '../api-helpers'
import { getIdleTimeoutMs } from '../env-config'
import { getBtrfsHealthService } from '../resources/btrfs-health'
import { DiskCapacityUnavailableError, getDiskCapacityService } from '../resources/disk-capacity'
import { readHeavyWorkloadStats } from '../resources/heavy-stats'
import {
  DAEMON_CPU_QUOTA_PERCENT,
  DAEMON_MEMORY_HIGH_PERCENT,
  DAEMON_MEMORY_MAX_PERCENT,
  SESSION_MEMORY_MAX_PERCENT,
} from '../resources/limits'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { getResourceMonitor } from '../resources/resource-monitor-singleton'
import {
  computeCpuMax,
  getSystemInfo,
  readSystemCpuUsedPercent,
  readSystemMemory,
} from '../resources/system-info'
import { getTaskCleanupStatus } from '../resources/task-cleanup-singleton'
import { collectThermalSensors } from '../resources/thermal'
import type { RpcHandler } from '../rpc'
import { DaemonResourceParamsSchema } from '../schemas/wire-inbound/daemon'
import type { DaemonResourceOut, HeavyWorkloadOut } from '../schemas/wire-outbound/daemon-resource'
import { DaemonResourceSchema } from '../schemas/wire-outbound/daemon-resource'

/**
 * PSI 健康态映射：ResourceMonitor 内部状态 → wire 四档。
 *
 * 只有真实采样出的压力档位才映射 ok/warning/critical；
 * 读取失败（error）与尚未采样（unknown）都不是压力，统一 unavailable，
 * 避免容器无 PSI、启动初期被前端误报成高压/紧张。
 */
function mapPsiLevel(level: string): 'ok' | 'warning' | 'critical' | 'unavailable' {
  if (level === 'ok' || level === 'warning' || level === 'critical') return level
  return 'unavailable'
}

export const handleDaemonResource: RpcHandler<Record<string, unknown>, DaemonResourceOut> = async (
  ctx,
  rawParams,
) => {
  parseInbound('daemon/runtime/resource', DaemonResourceParamsSchema, rawParams)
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

  const taskCleanup = getTaskCleanupStatus()

  const thermal = { sensors: await collectThermalSensors() }

  const health = await getBtrfsHealthService().read()
  const btrfs: DaemonResourceOut['btrfs'] = { health }

  const sysInfo = await getSystemInfo()
  const systemMemory = await readSystemMemory()
  const systemCpu = { cores: sysInfo.cpuCores, usedPercent: await readSystemCpuUsedPercent() }
  const daemonCpuQuota = DAEMON_CPU_QUOTA_PERCENT
  const daemonMemHigh = DAEMON_MEMORY_HIGH_PERCENT
  const daemonMemMax = DAEMON_MEMORY_MAX_PERCENT

  const cpuMaxStr = computeCpuMax(daemonCpuQuota, sysInfo.cpuCores)
  const cpuQuotaMatch = cpuMaxStr.split(' ')
  const cpuCores =
    cpuMaxStr === 'max' ? sysInfo.cpuCores : Number(cpuQuotaMatch[0]) / Number(cpuQuotaMatch[1])

  const isolation: 'cgroup' | 'noop' = capabilities.resourceStats ? 'cgroup' : 'noop'
  // Ready states mean working ownership rather than fallback.
  const rawReason = resourceGuard.fallbackReason
  const fallbackReason: string | null =
    rawReason &&
    rawReason !== 'cgroup-ready' &&
    rawReason !== 'pgid-ready' &&
    rawReason !== 'windows-ready'
      ? rawReason
      : null

  // per-session memory max (same formula as ResourceGuard.writeDefaultLimits)
  const sessionMemMaxPercent = (daemonMemMax * SESSION_MEMORY_MAX_PERCENT) / 100
  const sessionMemMaxBytes = Math.floor(sysInfo.memTotalBytes * (sessionMemMaxPercent / 100))

  const snapshots = resourceMonitor ? await resourceMonitor.freezeSnapshot() : { sessions: [] }

  const now = Date.now()
  const idleTimeoutMs = getIdleTimeoutMs()
  const sessions: DaemonResourceOut['sessions'] = []
  for (const s of snapshots.sessions) {
    const entry = ctx.registry.get(s.sessionId)
    if (!entry) {
      // scope 已建、registry entry 已被关闭流程移除：这条没有身份，跳过它，
      // 不能让一条竞态数据打穿整份共享响应。
      console.warn(`[daemon-resource] skip session ${s.sessionId}: registry entry missing`)
      continue
    }

    sessions.push({
      sessionId: s.sessionId,
      taskId: entry.taskId,
      agentId: entry.agentId,
      runtimeType: entry.runtimeType,
      taskTitle: null,
      agentName: null,
      isolation: capabilities.resourceStats ? ('cgroup' as const) : ('noop' as const),
      cpu: {
        cores: s.cpuCores,
        quotaCores: s.cpuQuotaCores,
        throttleRatio: s.cpuThrottleRatio,
      },
      memory: {
        currentBytes: s.memoryCurrentBytes,
        peakBytes: s.memoryPeakBytes,
        maxBytes: sessionMemMaxBytes,
        oomKilled: s.memoryOomKills > 0,
      },
      io: {
        readBps: s.ioReadBps,
        writeBps: s.ioWriteBps,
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
        status: entry.status,
        runtimeOutputAgeMs: entry.lastRuntimeOutputAt > 0 ? now - entry.lastRuntimeOutputAt : null,
        turnAgeMs: entry.lastTurnAt ? now - entry.lastTurnAt : null,
        idleDeadlineMs:
          entry.status === 'idle' && idleTimeoutMs > 0 ? entry.lastActiveAt + idleTimeoutMs : null,
      },
    })
  }

  // 读取 heavy workload 状态（cgroup 隔离生效时）
  const heavyWorkloads: HeavyWorkloadOut[] = []
  if (isolation === 'cgroup') {
    try {
      const stats = await readHeavyWorkloadStats(resourceGuard.heavyRootPath)
      for (const w of stats) {
        heavyWorkloads.push({
          name: w.name,
          alive: w.alive,
          pidsCurrent: w.pidsCurrent,
          pidsMax: w.pidsMax,
          memory: {
            currentBytes: w.memory.currentBytes,
            peakBytes: w.memory.peakBytes,
            maxBytes: w.memory.maxBytes,
            oomKilled: w.memory.oomKilled,
          },
          cpu: {
            cores: w.cpu.cores,
            throttleRatio: w.cpu.throttleRatio,
          },
          io: {
            readBps: w.io.readBps,
            writeBps: w.io.writeBps,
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
    fallbackReason: fallbackReason,
    ...(systemMemory ? { systemMemory } : {}),
    systemCpu,
    guard: {
      psi: {
        memory: mapPsiLevel(psiHealth.memory),
        io: mapPsiLevel(psiHealth.io),
      },
      limits: {
        cpuCores: cpuCores,
        memoryHighBytes: Math.floor(sysInfo.memTotalBytes * (daemonMemHigh / 100)),
        memoryMaxBytes: Math.floor(sysInfo.memTotalBytes * (daemonMemMax / 100)),
      },
    },
    disk,
    btrfs,
    thermal,
    // 与 sessions 行同源：跳过的 scope（entry 已移除 / 快照读取失败）不能只算计数。
    activeSessionCount: sessions.length,
    sessions,
    heavyWorkloads: heavyWorkloads,
    ...(taskCleanup ? { taskCleanup } : {}),
  })
}
