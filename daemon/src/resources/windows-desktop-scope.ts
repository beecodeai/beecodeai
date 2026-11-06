import type { ResourceStats, RuntimeResourceScope } from './interface'

type ProcessKill = (pid: number, signal?: NodeJS.Signals | 0) => boolean

/**
 * Windows Worker ownership scope.
 *
 * The attached PID is the native worker host. That process owns the Worker and
 * Runtime descendants through a Job Object configured with KILL_ON_JOB_CLOSE,
 * so terminating the host atomically tears down the whole owned tree.
 */
export class WindowsDesktopResourceScope implements RuntimeResourceScope {
  private nativeHostPid: number | undefined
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
      throw new Error(`desktop container PID must be a positive safe integer: ${pid}`)
    }
    if (this.nativeHostPid !== undefined && this.nativeHostPid !== pid) {
      throw new Error(
        `session ${this.sessionId} is already attached to desktop container ${this.nativeHostPid}`,
      )
    }
    if (this.nativeHostPid === pid) return
    if (!this.probe(pid)) throw new Error(`desktop container ${pid} is not alive`)
    this.nativeHostPid = pid
  }

  async stats(): Promise<ResourceStats> {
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

  async kill(): Promise<void> {
    if (this.nativeHostPid === undefined) return
    try {
      this.killImpl(this.nativeHostPid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }

  async waitUntilEmpty(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (await this.isAlive()) {
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs))
    }
    return true
  }

  async close(_signal?: AbortSignal): Promise<void> {
    if (this.nativeHostPid !== undefined && (await this.isAlive())) {
      throw new Error(`desktop container ${this.nativeHostPid} is still alive`)
    }
  }

  async isAlive(): Promise<boolean> {
    if (this.nativeHostPid === undefined) return true
    return this.probe(this.nativeHostPid)
  }

  async readCpuMax(): Promise<{ quota: number; period: number; isMax: boolean }> {
    return { quota: 0, period: 100_000, isMax: true }
  }

  private probe(pid: number): boolean {
    try {
      this.killImpl(pid, 0)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
      throw error
    }
  }
}
