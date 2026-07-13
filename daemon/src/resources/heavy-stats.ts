/**
 * Heavy workload cgroup 统计 — 从 heavy/ 目录直接读取 cgroup 文件并计算资源指标。
 *
 * 复用 CgroupResourceScope + resource-monitor 纯函数计算 delta，
 * 避免公式漂移。每个 workload 构造 scope 走和 session 完全一致的解析路径。
 *
 * 采样窗口：T1 read（all workload 并行）→ sleep 200ms → T2 read（并行）→ 算 delta。
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { CgroupResourceScope } from './cgroup-scope'
import { computeCpuPercent, computeThrottleRatio, type SamplePoint } from './resource-monitor'

const DELTA_SLEEP_MS = 200

export interface HeavyWorkloadStats {
  name: string
  alive: boolean
  pids_current: number
  pids_max: number
  cpu: {
    cores: number
    throttle_ratio: number
  }
  memory: {
    current_bytes: number
    peak_bytes: number
    max_bytes: number
    oom_killed: boolean
  }
  io: {
    read_bps: number
    write_bps: number
  }
}

/**
 * 读取所有 heavy workload 的资源统计。
 *
 * cgroup 隔离生效时，heavy root 已初始化（由 ResourceGuard.ensureHeavyRoot 保证）。
 * memory.max / pids.max 由调用方传入公式计算值（子 cgroup 不显式写限额时继承自父节点，
 * 直接读 <name>/memory.max 会返回 "max"）。
 *
 * @param heavyRoot — heavy cgroup 根路径（如 /sys/fs/cgroup/.../heavy）
 * @param memoryMaxBytes — heavy root 配置的内存硬上限（公式计算值）
 * @param pidsMax — heavy root 配置的进程数上限
 */
export async function readHeavyWorkloadStats(
  heavyRoot: string,
  memoryMaxBytes?: number,
  pidsMax?: number,
): Promise<HeavyWorkloadStats[]> {
  let entries: string[]
  try {
    entries = await readdir(heavyRoot)
  } catch {
    return []
  }

  if (entries.length === 0) return []

  const scopes = entries
    .sort()
    .map((name) => ({ name, scope: new CgroupResourceScope(join(heavyRoot, name), name) }))

  // 批量读 T1（所有 workload 并行）
  const t1Data = await readT1Snapshots(scopes)

  // 批量 sleep 200ms（一次，不按 workload 累加）
  await sleep(DELTA_SLEEP_MS)

  // 批量读 T2 + 算 delta
  const results = await Promise.all(
    scopes.map(async ({ name, scope }) => {
      const t1 = t1Data.get(name)
      if (!t1) {
        return stoppedWorkload(name, memoryMaxBytes ?? 0, pidsMax ?? 0)
      }

      try {
        const stats = await scope.stats()
        const now = Date.now()
        const curr: SamplePoint = { timestamp: now, stats }

        // 复用现有纯函数算 delta
        const cpuPercent = computeCpuPercent(t1, curr) // returns percentage (e.g. 560 = 5.6 cores)
        const cpuCores = cpuPercent / 100
        const throttleRatio = computeThrottleRatio(t1, curr)

        // IO 速率同 freezeSnapshot 公式
        const deltaSec = DELTA_SLEEP_MS / 1000
        const prevIoRead = t1.stats.ioStats.reduce((sum, e) => sum + e.rbytes, 0)
        const prevIoWrite = t1.stats.ioStats.reduce((sum, e) => sum + e.wbytes, 0)
        const currIoRead = stats.ioStats.reduce((sum, e) => sum + e.rbytes, 0)
        const currIoWrite = stats.ioStats.reduce((sum, e) => sum + e.wbytes, 0)
        const ioReadBps = deltaSec > 0 ? Math.max(0, (currIoRead - prevIoRead) / deltaSec) : 0
        const ioWriteBps = deltaSec > 0 ? Math.max(0, (currIoWrite - prevIoWrite) / deltaSec) : 0

        return {
          name,
          alive: stats.pidsCurrent > 0,
          pids_current: stats.pidsCurrent,
          pids_max: pidsMax ?? 0,
          cpu: { cores: cpuCores, throttle_ratio: throttleRatio },
          memory: {
            current_bytes: stats.memoryCurrent,
            peak_bytes: stats.memoryPeak,
            max_bytes: memoryMaxBytes ?? 0,
            oom_killed: stats.memoryEvents.oomKill > 0,
          },
          io: { read_bps: ioReadBps, write_bps: ioWriteBps },
        }
      } catch {
        return stoppedWorkload(name, memoryMaxBytes ?? 0, pidsMax ?? 0)
      }
    }),
  )

  return results
}

/** 并发读所有 workload 的 T1 快照 */
async function readT1Snapshots(
  scopes: { name: string; scope: CgroupResourceScope }[],
): Promise<Map<string, SamplePoint>> {
  const results = new Map<string, SamplePoint>()
  const now = Date.now()
  await Promise.all(
    scopes.map(async ({ name, scope }) => {
      try {
        const stats = await scope.stats()
        results.set(name, { timestamp: now, stats })
      } catch {
        // scope 不可用 → 跳过，后续标记为 stopped
      }
    }),
  )
  return results
}

function stoppedWorkload(
  name: string,
  memoryMaxBytes: number,
  pidsMax: number,
): HeavyWorkloadStats {
  return {
    name,
    alive: false,
    pids_current: 0,
    pids_max: pidsMax,
    cpu: { cores: 0, throttle_ratio: 0 },
    memory: {
      current_bytes: 0,
      peak_bytes: 0,
      max_bytes: memoryMaxBytes,
      oom_killed: false,
    },
    io: { read_bps: 0, write_bps: 0 },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
