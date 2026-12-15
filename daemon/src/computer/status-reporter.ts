import { RpcError } from '../errors'
import { SERVER_REQUEST_RETRY_DELAYS_MS } from '../session-manager/server-client'
import type { PublicSessionStatus } from '../session-manager/session-manager-contract'

export interface ComputerStatusSnapshot {
  reportSeq: number
  sessions: Array<{ sessionId: number; lastStatus: PublicSessionStatus }>
}

export interface ComputerStatusReporterOptions {
  snapshot(): ComputerStatusSnapshot['sessions']
  send(report: ComputerStatusSnapshot): Promise<{ status: 'acknowledged'; reportSeq: number }>
  sleep(ms: number): Promise<void>
  /**
   * 每个上报周期开始前自愈本机运行期发布文件（`daemon.runtime.json`）。
   * 失败只记 warning，不阻断上报。
   */
  ensureRuntimeState?(): void
  onAcknowledged?(sessions: ComputerStatusSnapshot['sessions']): void | Promise<void>
  onSuperseded?(): void | Promise<void>
  onDeleted?(): void | Promise<void>
  heartbeatMs?: number
}

export class ComputerStatusReporter {
  private readonly options: ComputerStatusReporterOptions
  private readonly heartbeatMs: number
  private active = false
  private dirty = false
  private reportSeq = 0
  private running: Promise<void> | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null

  constructor(options: ComputerStatusReporterOptions) {
    this.options = options
    this.heartbeatMs = options.heartbeatMs ?? 30_000
  }

  start(): void {
    if (this.active) return
    this.active = true
    this.trigger()
    // 自愈只挂在 30 秒心跳上：状态变化触发的上报不走 ensure，避免每次会话状态
    // 变化都读一次运行期文件，也避免被在途上报拖住。
    this.heartbeat = setInterval(() => {
      this.ensureRuntimeState()
      this.trigger()
    }, this.heartbeatMs)
  }

  changed(): void {
    if (this.active) this.trigger()
  }

  waitForIdle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  async stop(options: { timeoutMs?: number } = {}): Promise<void> {
    this.active = false
    this.dirty = false
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    const idle = this.waitForIdle()
    if (options.timeoutMs === undefined) {
      await idle
      return
    }
    // 停机时给在途上报一个显式上限，避免 daemon 退出被拖死；失败由 P0/P2 兜底。
    await Promise.race([
      idle,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  private trigger(): void {
    this.dirty = true
    if (this.running) return
    const running = this.run().finally(() => {
      if (this.running === running) this.running = null
    })
    this.running = running
  }

  /** 心跳自愈运行期发布文件；失败只记 warning，不阻断状态上报。 */
  private ensureRuntimeState(): void {
    if (!this.options.ensureRuntimeState) return
    try {
      this.options.ensureRuntimeState()
    } catch (error) {
      console.warn('[status-report] runtime state ensure failed:', error)
    }
  }

  private async run(): Promise<void> {
    while (this.active && this.dirty) {
      this.dirty = false
      const report = {
        reportSeq: ++this.reportSeq,
        sessions: this.options.snapshot(),
      }
      const acknowledged = await this.sendWithRetry(report)
      if (acknowledged) await this.options.onAcknowledged?.(report.sessions)
    }
  }

  private async sendWithRetry(report: ComputerStatusSnapshot): Promise<boolean> {
    // 首次立即发送，失败只重试 1 次（100ms）；与其余控制面请求共用同一策略。
    const delays = [0, ...SERVER_REQUEST_RETRY_DELAYS_MS]
    for (const delay of delays) {
      if (!this.active) return false
      if (delay > 0) await this.options.sleep(delay)
      try {
        const acknowledgement = await this.options.send(report)
        if (
          acknowledgement.status !== 'acknowledged' ||
          acknowledgement.reportSeq !== report.reportSeq
        )
          throw new Error('Invalid status report acknowledgement')
        return true
      } catch (error) {
        if (error instanceof RpcError && error.code === 'DaemonInstanceSuperseded') {
          this.active = false
          this.dirty = false
          if (this.heartbeat) clearInterval(this.heartbeat)
          this.heartbeat = null
          await this.options.onSuperseded?.()
          return false
        }
        if (error instanceof RpcError && error.code === 'ComputerDeleted') {
          this.active = false
          this.dirty = false
          if (this.heartbeat) clearInterval(this.heartbeat)
          this.heartbeat = null
          await this.options.onDeleted?.()
          return false
        }
      }
    }
    return false
  }
}
