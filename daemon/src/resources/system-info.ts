/**
 * system-info — 运行时读取系统资源信息
 *
 * 从 /proc/meminfo 和 nproc 获取物理内存和 CPU 核数，
 * 用于将百分比配置换算为 cgroup 绝对值。
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { cpus, freemem, totalmem } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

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
  return totalmem()
}

const execFileAsync = promisify(execFile)

/** 整机内存占用（跨平台）；读不到时由调用方缺省该字段。 */
export interface SystemMemory {
  totalBytes: number
  availableBytes: number
  usedPercent: number
}

/** 可注入依赖，便于在非目标平台单测 Linux/macOS 分支。 */
export interface SystemMemoryDeps {
  platform?: NodeJS.Platform
  totalmem?: () => number
  freemem?: () => number
  readProcMemInfo?: () => Promise<string | null>
  runVmStat?: () => Promise<string | null>
}

/**
 * 读取整机内存占用。
 *
 * - Linux：/proc/meminfo 的 MemTotal / MemAvailable
 * - macOS：vm_stat 的「活动内存」= (Anonymous pages − Pages purgeable + Pages wired down
 *   + Pages occupied by compressor) × pageSize，available = total − active
 * - 其他（含 Windows）：os.totalmem() / os.freemem()（Windows 为可用物理内存）
 *
 * 读不到（total ≤ 0、available 非有限、或 macOS vm_stat 失败）返回 null，
 * 由调用方缺省字段，绝不产出 0/0 或 NaN。
 */
export async function readSystemMemory(deps: SystemMemoryDeps = {}): Promise<SystemMemory | null> {
  const platform = deps.platform ?? process.platform
  const getTotal = deps.totalmem ?? totalmem

  if (platform === 'darwin') {
    const stdout = await (deps.runVmStat ?? runVmStat)()
    if (stdout === null) return null
    const activeBytes = parseDarwinActiveBytes(stdout)
    if (activeBytes === null) return null
    const totalBytes = getTotal()
    return finalizeSystemMemory(totalBytes, totalBytes - activeBytes)
  }

  if (platform === 'linux') {
    const content = await (deps.readProcMemInfo ?? readProcMemInfo)()
    if (content !== null) {
      const totalKb = parseMemInfoKb(content, 'MemTotal')
      const availableKb = parseMemInfoKb(content, 'MemAvailable')
      if (totalKb !== null && availableKb !== null) {
        return finalizeSystemMemory(totalKb * 1024, availableKb * 1024)
      }
    }
    return finalizeSystemMemory(getTotal(), (deps.freemem ?? freemem)())
  }

  return finalizeSystemMemory(getTotal(), (deps.freemem ?? freemem)())
}

/** 由 total/available 归一化；无效输入返回 null，available clamp 到 [0, total]。 */
export function finalizeSystemMemory(
  totalBytes: number,
  availableBytes: number,
): SystemMemory | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null
  if (!Number.isFinite(availableBytes)) return null
  const available = Math.min(totalBytes, Math.max(0, availableBytes))
  const usedPercent = Math.round(((totalBytes - available) / totalBytes) * 10000) / 100
  return {
    totalBytes: Math.floor(totalBytes),
    availableBytes: Math.floor(available),
    usedPercent,
  }
}

/** 解析 macOS vm_stat 的「活动内存」字节数；缺关键计数返回 null。 */
export function parseDarwinActiveBytes(stdout: string): number | null {
  const pageSizeMatch = stdout.match(/page size of (\d+) bytes/)
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null
  const page = (label: string): number | undefined => {
    const line = stdout.split('\n').find((entry) => entry.trimStart().startsWith(label + ':'))
    if (!line) return undefined
    const match = line.match(/:\s*(\d+)/)
    return match ? Number(match[1]) : undefined
  }
  const anonymous = page('Anonymous pages')
  const purgeable = page('Pages purgeable') ?? 0
  const wired = page('Pages wired down')
  const compressed = page('Pages occupied by compressor')
  if (anonymous === undefined || wired === undefined || compressed === undefined) return null
  const activePages = Math.max(0, anonymous - purgeable) + wired + compressed
  return activePages * pageSize
}

function parseMemInfoKb(content: string, key: string): number | null {
  const match = content.match(new RegExp('^' + key + ':\\s+(\\d+)\\s+kB', 'm'))
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

/** os.cpus() 各核累计时间的汇总（idle 与 total 均为累计值）。 */
export interface CpuTimesSample {
  idle: number
  total: number
}

export interface SystemCpuDeps {
  sample?: () => CpuTimesSample
  sleep?: (ms: number) => Promise<void>
}

/** 汇总 os.cpus() 各核累计时间，用于按两次采样的差值计算使用率。 */
export function sampleCpuTimes(snapshot = cpus()): CpuTimesSample {
  let idle = 0
  let total = 0
  for (const cpu of snapshot) {
    const times = cpu.times
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

/**
 * 宿主 CPU 使用率：请求内读两次 os.cpus() 累计时间、间隔 windowMs 求差，范围 0-100。
 *
 * 无跨请求状态，每次调用都有结果；100ms 兼顾响应与稳定性，
 * 同一资源请求里 statfs/findmnt/btrfs 超时本就 1s，100ms 可忽略。
 */
export async function readSystemCpuUsedPercent(
  windowMs = 100,
  deps: SystemCpuDeps = {},
): Promise<number> {
  const sample = deps.sample ?? (() => sampleCpuTimes())
  const wait = deps.sleep ?? sleep
  const before = sample()
  await wait(windowMs)
  const after = sample()
  const totalDelta = after.total - before.total
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return 0
  const idleDelta = Math.max(0, after.idle - before.idle)
  const used = ((totalDelta - idleDelta) / totalDelta) * 100
  return Math.round(Math.min(100, Math.max(0, used)) * 100) / 100
}

async function readProcMemInfo(): Promise<string | null> {
  try {
    return await readFile('/proc/meminfo', 'utf-8')
  } catch {
    return null
  }
}

async function runVmStat(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/vm_stat', [])
    return stdout
  } catch {
    return null
  }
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
