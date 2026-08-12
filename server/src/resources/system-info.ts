/**
 * system-info — 运行时读取系统资源信息
 *
 * 从 /proc/meminfo 和 nproc 获取物理内存和 CPU 核数，
 * 用于将百分比配置换算为 cgroup 绝对值。
 */

import { readFile } from 'node:fs/promises'
import { cpus } from 'node:os'

/** 系统资源信息缓存（启动时读取一次即可） */
let cachedSystemInfo: SystemInfo | null = null

export interface SystemInfo {
  /** 物理内存总量（字节） */
  memTotalBytes: number
  /** CPU 核数 */
  cpuCores: number
}

/**
 * 读取系统资源信息（带缓存）。
 *
 * 从 /proc/meminfo 读取 MemTotal，从 os.cpus() 获取核数。
 */
export async function getSystemInfo(): Promise<SystemInfo> {
  if (cachedSystemInfo) return cachedSystemInfo

  const memTotalBytes = await readMemTotal()
  const cpuCores = cpus().length

  cachedSystemInfo = { memTotalBytes, cpuCores }
  return cachedSystemInfo
}

/** 重置缓存（测试用） */
export function resetSystemInfoCache(): void {
  cachedSystemInfo = null
}

/**
 * 从 /proc/meminfo 读取 MemTotal（字节）。
 *
 * /proc/meminfo 格式: `MemTotal:       16384000 kB`
 */
async function readMemTotal(): Promise<number> {
  try {
    const content = await readFile('/proc/meminfo', 'utf-8')
    const match = content.match(/MemTotal:\s+(\d+)\s+kB/)
    if (match) {
      return parseInt(match[1], 10) * 1024 // kB → bytes
    }
  } catch {
    // /proc/meminfo 不可用（非 Linux）
  }
  // fallback: 8GB
  return 8 * 1024 * 1024 * 1024
}

/**
 * 将百分比换算为 cgroup cpu.max 值。
 *
 * cpu.max 格式: `$QUOTA $PERIOD`
 * quota = 核数 × 百分比 × period
 *
 * @param percent — CPU 百分比（0-100）
 * @param period — 调度周期（默认 100000μs = 100ms）
 */
export function computeCpuMax(percent: number, cpuCores: number, period = 100_000): string {
  const quota = Math.max(1, Math.floor(cpuCores * (percent / 100) * period))
  return `${quota} ${period}`
}

/**
 * 将百分比换算为 cgroup 内存值（字节字符串）。
 *
 * @param percent — 内存百分比（0-100）
 * @param memTotalBytes — 物理内存总量（字节）
 */
export function computeMemoryBytes(percent: number, memTotalBytes: number): string {
  return String(Math.max(1, Math.floor(memTotalBytes * (percent / 100))))
}

/**
 * 从 cgroup cpu.max 字符串解析出 quota 和 period。
 *
 * cpu.max 格式: `$QUOTA $PERIOD` 或 `max $PERIOD`
 */
export function parseCpuMax(content: string): { quota: number; period: number; isMax: boolean } {
  const parts = content.trim().split(/\s+/)
  if (parts.length < 2) return { quota: 0, period: 100_000, isMax: true }
  const period = parseInt(parts[1], 10) || 100_000
  if (parts[0] === 'max') return { quota: 0, period, isMax: true }
  const quota = parseInt(parts[0], 10) || 0
  return { quota, period, isMax: false }
}
