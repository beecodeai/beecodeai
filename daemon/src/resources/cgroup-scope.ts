/**
 * CgroupResourceScope — 基于 cgroup v2 的 session 资源管控实现
 *
 * 通过直接读写 cgroup 文件系统管理 session 级资源：
 * - attachPid: echo <pid> > cgroup.procs
 * - kill: echo 1 > cgroup.kill
 * - stats: 读 cpu.stat / memory.current / io.stat / pids.current
 * - close: 轮询 cgroup.procs → rmdir
 */

import { readFile, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ResourceStats, RuntimeResourceScope } from './interface'
import {
  parseCpuStat,
  parseIoStat,
  parseMemoryCurrent,
  parseMemoryEvents,
  parseMemoryStat,
  parsePidsCurrent,
  parsePressure,
} from './utils'

/** close 时轮询 cgroup.procs 为空的超时 (ms) */
const CLOSE_POLL_TIMEOUT_MS = 5_000
/** close 轮询间隔 (ms) */
const CLOSE_POLL_INTERVAL_MS = 100

export class CgroupResourceScope implements RuntimeResourceScope {
  readonly sessionId: string
  private readonly cgroupPath: string

  constructor(cgroupPath: string, sessionId: string) {
    this.cgroupPath = cgroupPath
    this.sessionId = sessionId
  }

  async isAlive(): Promise<boolean> {
    try {
      await stat(this.cgroupPath)
      return true
    } catch {
      return false
    }
  }

  async attachPid(pid: number): Promise<void> {
    await writeFile(join(this.cgroupPath, 'cgroup.procs'), String(pid))
  }

  async kill(): Promise<void> {
    await writeFile(join(this.cgroupPath, 'cgroup.kill'), '1')
  }

  async readCpuMax(): Promise<{ quota: number; period: number; isMax: boolean }> {
    try {
      const content = await this.readOptional('cpu.max')
      const parts = content.trim().split(/\s+/)
      if (parts.length < 2) return { quota: 0, period: 100_000, isMax: true }
      const period = parseInt(parts[1], 10) || 100_000
      if (parts[0] === 'max') return { quota: 0, period, isMax: true }
      const quota = parseInt(parts[0], 10) || 0
      return { quota, period, isMax: quota <= 0 }
    } catch {
      return { quota: 0, period: 100_000, isMax: true }
    }
  }

  async stats(): Promise<ResourceStats> {
    const cpuContent = await this.readOptional('cpu.stat')
    const cpuStat = parseCpuStat(cpuContent)

    const memCurrent = parseMemoryCurrent(await this.readOptional('memory.current'))

    let memPeak = memCurrent
    try {
      const peakContent = await this.readOptional('memory.peak')
      if (peakContent) {
        const peak = parseInt(peakContent.trim(), 10)
        if (!Number.isNaN(peak) && peak > 0) memPeak = peak
      }
    } catch {
      // memory.peak 在旧内核上不存在，fallback 到 memory.current
    }

    const memStat = parseMemoryStat(await this.readOptional('memory.stat'))
    const memEvents = parseMemoryEvents(await this.readOptional('memory.events'))

    const pidsCurrent = parsePidsCurrent(await this.readOptional('pids.current'))

    const ioContent = await this.readOptional('io.stat')
    const ioStats = parseIoStat(ioContent)

    const cpuPressure = parsePressure(await this.readOptional('cpu.pressure'))
    const memPressure = parsePressure(await this.readOptional('memory.pressure'))
    const ioPressure = parsePressure(await this.readOptional('io.pressure'))

    return {
      cpuUsageUsec: cpuStat.usageUsec,
      cpuUserUsec: cpuStat.userUsec,
      cpuSystemUsec: cpuStat.systemUsec,
      cpuNrPeriods: cpuStat.nrPeriods,
      cpuThrottledUsec: cpuStat.throttledUsec,
      cpuNrThrottled: cpuStat.nrThrottled,
      memoryCurrent: memCurrent,
      memoryPeak: memPeak,
      memoryAnon: memStat.anon,
      memoryFile: memStat.file,
      memoryEvents: memEvents,
      pidsCurrent,
      ioStats,
      cpuPressure,
      memoryPressure: memPressure,
      ioPressure,
    }
  }

  async close(): Promise<void> {
    const procsPath = join(this.cgroupPath, 'cgroup.procs')
    const deadline = Date.now() + CLOSE_POLL_TIMEOUT_MS

    // 轮询等待 cgroup.procs 为空
    while (Date.now() < deadline) {
      try {
        const content = await readFile(procsPath, 'utf-8')
        if (content.trim() === '') break
      } catch {
        // 文件不存在 = 进程已清空
        break
      }
      await sleep(CLOSE_POLL_INTERVAL_MS)
    }

    // 删除 cgroup 目录（cgroup 是空内核目录，用 rmdir 而非 recursive rm）
    await rmdir(this.cgroupPath)
  }

  /** 读取 cgroup 文件，文件不存在或读取失败时返回空字符串 */
  private async readOptional(filename: string): Promise<string> {
    try {
      return await readFile(join(this.cgroupPath, filename), 'utf-8')
    } catch {
      return ''
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
