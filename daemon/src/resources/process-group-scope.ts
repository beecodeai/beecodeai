import type { ResourceStats, RuntimeResourceScope } from './interface'

type ProcessKill = (pid: number, signal?: NodeJS.Signals | 0) => boolean

export class ProcessGroupResourceScope implements RuntimeResourceScope {
  private processGroupId: number | undefined
  private readonly killImpl: ProcessKill
  private readonly pollIntervalMs: number

  constructor(
    readonly sessionId: number,
    options: {
      readonly killImpl?: ProcessKill
      readonly pollIntervalMs?: number
    } = {},
  ) {
    this.killImpl = options.killImpl ?? process.kill
    this.pollIntervalMs = options.pollIntervalMs ?? 50
  }

  async attachPid(pid: number): Promise<void> {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      throw new Error(`process group leader PID must be a positive safe integer: ${pid}`)
    }
    if (this.processGroupId !== undefined && this.processGroupId !== pid) {
      throw new Error(
        `session ${this.sessionId} is already attached to process group ${this.processGroupId}`,
      )
    }
    if (this.processGroupId === pid) return
    if (!this.probe(pid)) throw new Error(`process group ${pid} is not alive`)
    this.processGroupId = pid
  }

  async stats(): Promise<ResourceStats> {
    return zeroResourceStats()
  }

  async kill(): Promise<void> {
    if (this.processGroupId === undefined) return
    try {
      this.killImpl(-this.processGroupId, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }

  async waitUntilEmpty(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (true) {
      try {
        if (!(await this.isAlive())) return true
      } catch (error) {
        // Darwin reports EPERM for a negative PGID while only zombies await reaping.
        // Retry inside the existing deadline, but never reinterpret EPERM as an empty group.
        if ((error as NodeJS.ErrnoException).code !== 'EPERM' || Date.now() >= deadline) {
          throw error
        }
      }
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs))
    }
  }

  async close(_signal?: AbortSignal): Promise<void> {
    if (this.processGroupId !== undefined && (await this.isAlive())) {
      throw new Error(`process group ${this.processGroupId} is still alive`)
    }
  }

  async isAlive(): Promise<boolean> {
    if (this.processGroupId === undefined) return true
    return this.probe(this.processGroupId)
  }

  private probe(processGroupId: number): boolean {
    try {
      this.killImpl(-processGroupId, 0)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
      throw error
    }
  }

  async readCpuMax(): Promise<{ quota: number; period: number; isMax: boolean }> {
    return { quota: 0, period: 100_000, isMax: true }
  }
}

function zeroResourceStats(): ResourceStats {
  const pressure = {
    some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
    full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
  }
  return {
    cpuUsageUsec: 0,
    cpuUserUsec: 0,
    cpuSystemUsec: 0,
    cpuNrPeriods: 0,
    cpuThrottledUsec: 0,
    cpuNrThrottled: 0,
    memoryCurrent: 0,
    memoryPeak: 0,
    memoryAnon: 0,
    memoryFile: 0,
    memoryEvents: { high: 0, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
    pidsCurrent: 0,
    ioStats: [],
    cpuPressure: pressure,
    memoryPressure: pressure,
    ioPressure: pressure,
  }
}
