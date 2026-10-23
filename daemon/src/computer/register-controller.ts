import type { ComputerConfig, ComputerConfigRead } from './config'

export type RegisterResult =
  | { kind: 'success'; computerId: number }
  | { kind: 'transient'; message: string; status?: number; code?: string }
  | { kind: 'blocked'; message: string; status?: number; code?: string }
  | { kind: 'superseded'; message: string; code: 'DaemonInstanceSuperseded' }
  | { kind: 'deleted'; message: string; code: 'ComputerDeleted' }

/** 一次隧道连接的生命周期：ready 在就绪 probe 成功/失败时 settle，closed 在连接结束时 settle。 */
export interface RegisterConnection {
  readonly ready: Promise<RegisterResult>
  readonly closed: Promise<RegisterResult>
  close(): void
}

export type RegisterState =
  | 'configuration_error'
  | 'registering'
  | 'retrying'
  | 'blocked'
  | 'registered'
  | 'superseded'
  | 'deleting'
  | 'deleted'
  | 'stopped'
export interface RegisterSnapshot {
  state: RegisterState
  attempt: number
  last_error: unknown | null
  next_retry_at: number | null
  registered_at: number | null
  runtime_stop_attempt: number
  runtime_stop_errors: Array<{ id: number; message: string }>
  next_runtime_stop_retry_at: number | null
}

export interface RegisterControllerDeps {
  getConfig(): ComputerConfigRead
  connect(
    config: ComputerConfig,
    listenPort: number,
    signal: AbortSignal,
  ): Promise<RegisterConnection>
  stopRuntimes(
    reason: 'computer_deleted' | 'daemon_shutdown',
  ): Promise<Array<{ id: number; message: string }>>
  sleep(ms: number): Promise<void>
  now(): number
  random(): number
  onState?(state: RegisterSnapshot): void
  onRegistered?(): void
}

export class RegisterController {
  private readonly deps: RegisterControllerDeps
  private port: number | null = null
  private running = false
  private terminal = false
  private stopped = false
  private transientAttempt = 0
  private abort: AbortController | null = null
  private wakeWaiter: (() => void) | null = null
  private runtimeDrain: Promise<Array<{ id: number; message: string }>> | null = null
  private current: RegisterSnapshot = {
    state: 'configuration_error',
    attempt: 0,
    last_error: null,
    next_retry_at: null,
    registered_at: null,
    runtime_stop_attempt: 0,
    runtime_stop_errors: [],
    next_runtime_stop_retry_at: null,
  }

  constructor(deps: RegisterControllerDeps) {
    this.deps = deps
  }
  snapshot(): RegisterSnapshot {
    return structuredClone(this.current)
  }
  listenerReady(port: number): void {
    this.port = port
    this.wake()
  }
  markSuperseded(): void {
    if (this.terminal || this.stopped) return
    this.terminal = true
    this.abort?.abort()
    this.publish({
      state: 'superseded',
      last_error: {
        code: 'DaemonInstanceSuperseded',
        message: 'Another Daemon instance is current',
      },
      next_retry_at: null,
    })
  }
  async markDeleted(): Promise<void> {
    if (this.terminal || this.stopped) return
    this.abort?.abort()
    await this.deleteRuntimes({
      kind: 'deleted',
      code: 'ComputerDeleted',
      message: 'Computer is deleted',
    })
  }
  async stop(): Promise<void> {
    this.stopped = true
    this.wakeWaiter?.()
    try {
      let errors = await this.drainRuntimes('daemon_shutdown')
      if (errors.length > 0) errors = await this.drainRuntimes('daemon_shutdown')
      if (errors.length > 0)
        throw new AggregateError(
          errors.map((error) => new Error(`${error.id}: ${error.message}`)),
          'Runtime shutdown failed',
        )
      this.publish({ state: 'stopped', next_retry_at: null, next_runtime_stop_retry_at: null })
    } finally {
      // abort 只影响尚未建立的连接尝试；放到 drain/publish 之后，避免抢先关隧道。
      this.abort?.abort()
    }
  }

  private wake(): void {
    if (!this.running && !this.terminal && !this.stopped) void this.run()
  }
  private publish(patch: Partial<RegisterSnapshot>): void {
    this.current = { ...this.current, ...patch }
    this.deps.onState?.(this.snapshot())
  }
  private async run(): Promise<void> {
    this.running = true
    try {
      while (!this.terminal && !this.stopped) {
        const read = this.deps.getConfig()
        if (!read.valid || this.port === null) {
          this.publish({
            state: 'configuration_error',
            attempt: 0,
            last_error: read.valid ? { message: 'listener is not ready' } : { issues: read.issues },
            next_retry_at: null,
          })
          return
        }
        this.abort = new AbortController()
        this.publish({
          state: 'registering',
          attempt: this.transientAttempt + 1,
          last_error: null,
          next_retry_at: null,
        })
        let connection: RegisterConnection
        try {
          connection = await this.deps.connect(read.config, this.port, this.abort.signal)
        } catch (error) {
          this.abort = null
          if (!(await this.retry({ kind: 'transient', message: messageOf(error) }))) return
          continue
        }
        const ready = await connection.ready
        this.abort = null
        if (this.stopped || this.terminal) {
          connection.close()
          return
        }
        if (ready.kind !== 'success') {
          connection.close()
          if (!(await this.handleFailure(ready))) return
          continue
        }
        this.transientAttempt = 0
        this.publish({
          state: 'registered',
          attempt: 0,
          last_error: null,
          next_retry_at: null,
          registered_at: this.deps.now(),
        })
        this.deps.onRegistered?.()
        const closed = await connection.closed
        if (this.stopped || this.terminal) return
        if (!(await this.handleFailure(closed))) return
      }
    } finally {
      this.running = false
    }
  }

  /** 处理一次失败结果；返回 true 表示应继续重连循环，false 表示终态/停止。 */
  private async handleFailure(result: RegisterResult): Promise<boolean> {
    if (result.kind === 'success') return true
    if (result.kind === 'superseded') {
      this.terminal = true
      const errors = await this.drainRuntimes('daemon_shutdown')
      this.publish({
        state: 'superseded',
        last_error: result,
        next_retry_at: null,
        runtime_stop_attempt: 1,
        runtime_stop_errors: errors,
      })
      return false
    }
    if (result.kind === 'deleted') {
      await this.deleteRuntimes(result)
      return false
    }
    return this.retry(result)
  }

  private async retry(
    result: RegisterResult & { kind: 'transient' | 'blocked' },
  ): Promise<boolean> {
    if (this.stopped || this.terminal) return false
    if (result.kind === 'blocked') {
      const delay = 300_000 + this.deps.random() * 60_000
      this.publish({
        state: 'blocked',
        attempt: this.current.attempt,
        last_error: result,
        next_retry_at: this.deps.now() + delay,
      })
      await this.wait(delay)
      return true
    }
    this.transientAttempt++
    const slot = Math.min(60_000, 1000 * 2 ** (this.transientAttempt - 1))
    const delay = slot * (0.5 + 0.5 * this.deps.random())
    this.publish({
      state: 'retrying',
      attempt: this.transientAttempt,
      last_error: result,
      next_retry_at: this.deps.now() + delay,
    })
    await this.wait(delay)
    return true
  }

  private async deleteRuntimes(error: RegisterResult & { kind: 'deleted' }): Promise<void> {
    this.terminal = true
    this.publish({ state: 'deleting', last_error: error, next_retry_at: null })
    while (!this.stopped) {
      const attempt = this.current.runtime_stop_attempt + 1
      const errors = await this.drainRuntimes('computer_deleted')
      if (this.stopped) return
      if (errors.length === 0) {
        this.publish({
          state: 'deleted',
          runtime_stop_attempt: attempt,
          runtime_stop_errors: [],
          next_runtime_stop_retry_at: null,
        })
        return
      }
      const delay = 30_000 + this.deps.random() * 30_000
      this.publish({
        state: 'deleting',
        runtime_stop_attempt: attempt,
        runtime_stop_errors: errors,
        next_runtime_stop_retry_at: this.deps.now() + delay,
      })
      await this.wait(delay)
    }
  }

  private drainRuntimes(
    reason: 'computer_deleted' | 'daemon_shutdown',
  ): Promise<Array<{ id: number; message: string }>> {
    if (!this.runtimeDrain)
      this.runtimeDrain = this.deps.stopRuntimes(reason).finally(() => {
        this.runtimeDrain = null
      })
    return this.runtimeDrain
  }

  private async wait(ms: number): Promise<void> {
    let wake!: () => void
    const interrupted = new Promise<void>((resolve) => {
      wake = resolve
    })
    this.wakeWaiter = wake
    await Promise.race([this.deps.sleep(ms), interrupted])
    if (this.wakeWaiter === wake) this.wakeWaiter = null
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
