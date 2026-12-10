/**
 * Heavy workload cgroup 统计 — 从 heavy/ 目录直接读取 cgroup 文件并计算资源指标。
 *
 * 复用 CgroupResourceScope + resource-monitor 纯函数计算 delta，
 * 避免公式漂移。每个 workload 构造 scope 走和 session 完全一致的解析路径。
 *
 * 采样窗口：T1 read（all workload 并行）→ sleep 200ms → T2 read（并行）→ 算 delta。
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { CgroupResourceScope } from './cgroup-scope'
import { computeCpuPercent, computeThrottleRatio } from './resource-metrics'
import type { SamplePoint } from './resource-monitor-types'

const DELTA_SLEEP_MS = 200

export interface HeavyWorkloadStats {
  name: string
  alive: boolean
  pidsCurrent: number
  pidsMax: number
  cpu: {
    cores: number
    throttleRatio: number
  }
  memory: {
    currentBytes: number
    peakBytes: number
    maxBytes: number
    oomKilled: boolean
  }
  io: {
    readBps: number
    writeBps: number
  }
}

/**
 * 读取所有 heavy workload 的资源统计。
 *
 * cgroup 隔离生效时，heavy root 已初始化（由 ResourceGuard.ensureHeavyRoot 保证）。
 * **memory.max / pids.max 直接从 heavy/ 根目录文件读取**，与
 * `ensureHeavyRoot` 内写入值天然一致，避免公式重复导致的漂移。
 *
 * 子 workload cgroup 不显式写限额，直接读 <name>/memory.max 会返回 "max"，
 * 所以读父节点 `heavy/memory.max` 和 `heavy/pids.max`。
 *
 * @param heavyRoot — heavy cgroup 根路径（如 /sys/fs/cgroup/.../heavy）
 */
export async function readHeavyWorkloadStats(heavyRoot: string): Promise<HeavyWorkloadStats[]> {
  let entries: string[]
  try {
    entries = await readdir(heavyRoot)
  } catch {
    return []
  }

  if (entries.length === 0) return []

  // 过滤：只取子目录（heavy root 下还有 memory.max/pids.max 等文件）
  const dirEntries = await filterDirectories(heavyRoot, entries)
  if (dirEntries.length === 0) return []

  const [heavyMemMax, heavyPidsMax] = await readHeavyLimits(heavyRoot)

  const scopes = dirEntries
    .sort()
    .map((name) => ({ name, scope: new CgroupResourceScope(join(heavyRoot, name), Number(name)) }))

  // 批量读 T1（所有 workload 并行）
  const t1Data = await readT1Snapshots(scopes)

  // 批量 sleep 200ms（一次，不按 workload 累加）
  await sleep(DELTA_SLEEP_MS)

  // 批量读 T2 + 算 delta
  const results = await Promise.all(
    scopes.map(async ({ name, scope }) => {
      const t1 = t1Data.get(name)
      if (!t1) {
        return stoppedWorkload(name, heavyMemMax, heavyPidsMax)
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
          pidsCurrent: stats.pidsCurrent,
          pidsMax: heavyPidsMax,
          cpu: { cores: cpuCores, throttleRatio: throttleRatio },
          memory: {
            currentBytes: stats.memoryCurrent,
            peakBytes: stats.memoryPeak,
            maxBytes: heavyMemMax,
            oomKilled: stats.memoryEvents.oomKill > 0,
          },
          io: { readBps: ioReadBps, writeBps: ioWriteBps },
        }
      } catch {
        return stoppedWorkload(name, heavyMemMax, heavyPidsMax)
      }
    }),
  )

  return results
}

/** 从 heavy root 读取 memory.max 和 pids.max */
async function readHeavyLimits(heavyRoot: string): Promise<[number, number]> {
  let memMax = 0
  let pidsMax = 0
  try {
    const raw = await readFile(join(heavyRoot, 'memory.max'), 'utf-8')
    const parsed = parseInt(raw.trim(), 10)
    if (!Number.isNaN(parsed) && parsed > 0) memMax = parsed
  } catch {
    /* best-effort */
  }
  try {
    const raw = await readFile(join(heavyRoot, 'pids.max'), 'utf-8')
    const parsed = parseInt(raw.trim(), 10)
    if (!Number.isNaN(parsed) && parsed > 0) pidsMax = parsed
  } catch {
    /* best-effort */
  }
  return [memMax, pidsMax]
}

/** 从目录条目中筛选出子目录（排除普通文件如 memory.max/pids.max） */
async function filterDirectories(heavyRoot: string, entries: string[]): Promise<string[]> {
  const results: string[] = []
  await Promise.all(
    entries.map(async (name) => {
      try {
        const s = await stat(join(heavyRoot, name))
        if (s.isDirectory()) results.push(name)
      } catch {
        /* skip inaccessible */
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
    pidsCurrent: 0,
    pidsMax: pidsMax,
    cpu: { cores: 0, throttleRatio: 0 },
    memory: {
      currentBytes: 0,
      peakBytes: 0,
      maxBytes: memoryMaxBytes,
      oomKilled: false,
    },
    io: { readBps: 0, writeBps: 0 },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
