/**
 * CgroupResourceScope — 基于 cgroup v2 的 session 资源管控实现
 *
 * 通过直接读写 cgroup 文件系统管理 session 级资源：
 * - attachPid: echo <pid> > cgroup.procs
 * - kill: echo 1 > cgroup.kill
 * - stats: 读 cpu.stat / memory.current / io.stat / pids.current
 * - close: 轮询 cgroup.events populated → rmdir（无硬超时，确保杀干净）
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

const DRAIN_POLL_INTERVAL_MS = 300

export class CgroupResourceScope implements RuntimeResourceScope {
  readonly sessionId: number
  private readonly cgroupPath: string

  constructor(cgroupPath: string, sessionId: number) {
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

  async waitUntilEmpty(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (true) {
      if ((await this.readPopulated()) === '0') return true
      if (Date.now() >= deadline) return false
      await sleep(Math.min(DRAIN_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())))
    }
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

  async close(signal?: AbortSignal): Promise<void> {
    const t0 = Date.now()
    let warned = false

    // 轮询 cgroup.events 的 populated 字段直到清空。
    // 强杀由上层在 drain timeout 后显式调用，避免父子进程被同时杀死而遗留 zombie。
    while (true) {
      // shutdown 信号 → 不等了，直接退出
      if (signal?.aborted) {
        console.info(
          `[cgroup-scope] close aborted: session=${this.sessionId}, elapsed=${Date.now() - t0}ms`,
        )
        return
      }

      const populated = await this.readPopulated()
      if (populated === '0') {
        try {
          await rmdir(this.cgroupPath)
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code
          if (code === 'ENOENT') {
            // 目录已被外部删除 → 视为已清理
          } else {
            // ENOTEMPTY/EBUSY/EACCES 等 → 真实失败，抛出让上层 cleanup 保持 cleanedUp=false 可重试
            console.error(
              `[cgroup-scope] close rmdir failed: session=${this.sessionId}, code=${code}`,
            )
            throw e
          }
        }
        console.info(
          `[cgroup-scope] close done: session=${this.sessionId}, elapsed=${Date.now() - t0}ms`,
        )
        return
      }

      // 超过 30s 打一次 WARN
      if (!warned && Date.now() - t0 > 30_000) {
        console.warn(
          `[cgroup-scope] close slow: session=${this.sessionId}, populated=${populated}, elapsed=30s, still waiting...`,
        )
        warned = true
      }

      // warn 前 1s 间隔，warn 后 10s 间隔
      await sleep(warned ? 10_000 : 1_000)
    }
  }

  /** 读取 cgroup.events 的 populated 字段：'1'=有进程，'0'=已清空。保守解析——不匹配时返回 '1' */
  private async readPopulated(): Promise<string> {
    try {
      const content = await readFile(join(this.cgroupPath, 'cgroup.events'), 'utf-8')
      const match = content.match(/^populated\s+(\d+)$/m)
      return match?.[1] ?? '1' // 格式异常 → 保守，继续等
    } catch (e) {
      // 区分文件不存在 vs 读取失败：文件不存在 → cgroup 已被删 → 视为已清空
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        // 再确认目录是否还在
        try {
          await stat(this.cgroupPath)
          // 目录还在但 cgroup.events 不存在 → 奇怪，保守处理继续等
          return '1'
        } catch {
          // 目录也不在了 → 已清空
          return '0'
        }
      }
      // 其他读取错误（EAGAIN 等）→ 保守，等下一轮
      return '1'
    }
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
