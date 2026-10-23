import type { RuntimeResourceScope, ScopeCleanupOutcome } from '../../resources/interface'
import { drainAndCloseScope } from '../../resources/scope-cleanup'
import type { WorkerStartConfig, WorkerStartupResult } from './worker-protocol'

export interface WorkerChild {
  pid?: number
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (error: Error) => void): this
}

export interface RuntimeWorkerSupervisorOptions {
  scope: Pick<RuntimeResourceScope, 'sessionId' | 'attachPid' | 'waitUntilEmpty' | 'kill' | 'close'>
  startConfig: WorkerStartConfig
  spawn(): WorkerChild
  onUnexpectedExit?(error: Error): void | Promise<void>
  /** Worker 报告：适配器在预算内无法停止当前 turn，Session 需要正常结束。 */
  onInterruptUnsettled?(): void
  onAcceptanceTerminationStarted?(): void | Promise<void>
  onMessageCommitted?(committedThrough: number): void
  onScopeCleanup?(sessionId: number): void | Promise<void>
  bootstrapTimeoutMs?: number
  startupTimeoutMs?: number
  reapTimeoutMs?: number
  closeGraceMs?: number
  signalGraceMs?: number
}

export class RuntimeWorkerFaultInjectionUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RuntimeWorkerFaultInjectionUnavailableError'
  }
}

/**
 * Owns the process boundary and startup handshake for one managed runtime Worker.
 *
 * A worker may not execute Runtime code until this class has attached its root PID to
 * the session scope. Any failure before that boundary is fail-closed.
 */
export class RuntimeWorkerSupervisor {
  private child: WorkerChild | undefined
  private controlPort: number | undefined
  private exitPromise: Promise<void> | undefined
  private readonly bootstrapTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly reapTimeoutMs: number
  private readonly closeGraceMs: number
  private readonly signalGraceMs: number
  private readonly controlAbort = new AbortController()
  private exited = false
  private shutdownPromise: Promise<unknown> | undefined
  private scopeCleanupPromise: Promise<void> | undefined
  private cleanupOutcome: ScopeCleanupOutcome | undefined
  private started = false
  private active = false
  private shutdownStarted = false
  private exitError: Error | undefined
  private unexpectedExitPromise: Promise<void> | undefined
  private pendingCommittedThrough = 0
  private attachPromise: Promise<void> | undefined
  private attached = false
  private bootstrapped = false
  private readonly bootstrapPromise: Promise<void>
  private resolveBootstrap!: () => void
  private rejectBootstrap!: (error: Error) => void
  private readonly startupResultPromise: Promise<WorkerStartupResult>
  private resolveStartupResult!: (result: WorkerStartupResult) => void
  private rejectStartupResult!: (error: Error) => void

  constructor(private readonly options: RuntimeWorkerSupervisorOptions) {
    this.bootstrapTimeoutMs = options.bootstrapTimeoutMs ?? 10_000
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000
    this.reapTimeoutMs = options.reapTimeoutMs ?? 2_000
    this.closeGraceMs = options.closeGraceMs ?? 2_000
    this.signalGraceMs = options.signalGraceMs ?? 1_000
    this.bootstrapPromise = new Promise<void>((resolve, reject) => {
      this.resolveBootstrap = resolve
      this.rejectBootstrap = reject
    })
    this.startupResultPromise = new Promise<WorkerStartupResult>((resolve, reject) => {
      this.resolveStartupResult = resolve
      this.rejectStartupResult = reject
    })
    void this.bootstrapPromise.catch(() => undefined)
    void this.startupResultPromise.catch(() => undefined)
  }

  get controlSignal(): AbortSignal {
    return this.controlAbort.signal
  }

  getCleanupOutcome(): ScopeCleanupOutcome | undefined {
    return this.cleanupOutcome
  }

  /** Worker-reported interrupt outcome: the active turn could not be stopped in budget. */
  reportInterruptUnsettled(): void {
    this.options.onInterruptUnsettled?.()
  }

  /**
   * Queue startup commits until the daemon has installed its readonly projector.
   * `committedThrough` 是 Message Store 的 durable 提交游标，只能单调推进；同一 Session 的 writer 唯一。
   */
  reportCommitted(committedThrough: number): void {
    if (!Number.isSafeInteger(committedThrough) || committedThrough < 0) {
      throw new Error(`invalid committed watermark: ${committedThrough}`)
    }
    if (!this.active) {
      this.pendingCommittedThrough = Math.max(this.pendingCommittedThrough, committedThrough)
      return
    }
    this.options.onMessageCommitted?.(committedThrough)
  }

  async start(): Promise<{ port: number; result: WorkerStartupResult }> {
    await this.spawnGate()
    await this.withTimeout(
      this.bootstrapPromise,
      this.bootstrapTimeoutMs,
      `worker bootstrap timed out for session ${this.options.scope.sessionId}`,
    )
    const result = await this.withTimeout(
      this.startupResultPromise,
      this.startupTimeoutMs,
      `worker startup timed out for session ${this.options.scope.sessionId}`,
    )
    if (this.exited && result.status === 'started') {
      throw new Error(
        `runtime Worker exited while starting session ${this.options.scope.sessionId}`,
      )
    }
    if (!this.exited && result.status === 'started') this.started = true
    return { port: this.controlPort!, result }
  }

  async attach(pid: number): Promise<void> {
    this.assertChildPid(pid)
    if (!this.attachPromise) {
      this.attachPromise = this.options.scope
        .attachPid(pid)
        .then(() => {
          this.attached = true
        })
        .catch((cause) => {
          const message = cause instanceof Error ? cause.message : String(cause)
          return this.fail(new Error(`attach worker pid=${pid} failed: ${message}`, { cause }))
        })
    }
    return this.attachPromise
  }

  async bootstrap(port: number): Promise<WorkerStartConfig> {
    if (!this.attached) {
      throw new Error(`runtime Worker is not attached for session ${this.options.scope.sessionId}`)
    }
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`invalid worker port for session ${this.options.scope.sessionId}: ${port}`)
    }
    if (this.controlPort !== undefined && this.controlPort !== port) {
      throw new Error(
        `conflicting worker port for session ${this.options.scope.sessionId}: ${this.controlPort} != ${port}`,
      )
    }
    this.controlPort = port
    this.bootstrapped = true
    this.resolveBootstrap()
    return this.options.startConfig
  }

  reportStartupResult(result: WorkerStartupResult): void {
    if (!this.bootstrapped) {
      throw new Error(
        `runtime Worker is not bootstrapped for session ${this.options.scope.sessionId}`,
      )
    }
    if (result.sessionId !== this.options.scope.sessionId) {
      throw new Error(
        `runtime Worker startup session mismatch: ${result.sessionId} != ${this.options.scope.sessionId}`,
      )
    }
    this.resolveStartupResult(result)
  }

  /** Enable running-phase exit handling after the daemon has installed its reader/projector. */
  async activate(): Promise<void> {
    if (!this.started) {
      throw (
        this.exitError ??
        new Error(`runtime Worker was not started for ${this.options.scope.sessionId}`)
      )
    }
    this.active = true
    if (this.pendingCommittedThrough > 0) {
      this.options.onMessageCommitted?.(this.pendingCommittedThrough)
      this.pendingCommittedThrough = 0
    }
    if (this.exitError) {
      await this.handleUnexpectedExit(this.exitError)
      throw this.exitError
    }
  }

  async terminateForAcceptance(): Promise<void> {
    if (!this.active || this.shutdownStarted || this.exited || !this.child || !this.exitPromise) {
      throw new RuntimeWorkerFaultInjectionUnavailableError(
        `runtime Worker is not active for session ${this.options.scope.sessionId}`,
      )
    }
    await this.options.onAcceptanceTerminationStarted?.()
    let delivered: boolean
    try {
      delivered = this.child.kill('SIGKILL')
    } catch (cause) {
      throw new Error(
        `acceptance SIGKILL delivery failed for session ${this.options.scope.sessionId}`,
        { cause },
      )
    }
    if (!delivered) {
      throw new Error(
        `acceptance SIGKILL was not delivered for session ${this.options.scope.sessionId}`,
      )
    }
    await this.withTimeout(
      this.exitPromise,
      this.reapTimeoutMs,
      `acceptance Worker reap timed out for session ${this.options.scope.sessionId}`,
    )
    await this.handleUnexpectedExit(this.exitError!)
  }

  private async spawnGate(): Promise<WorkerChild> {
    let child: WorkerChild
    try {
      child = this.options.spawn()
    } catch (error) {
      return this.fail(error)
    }
    this.child = child
    this.exitPromise = new Promise<void>((resolve) => {
      const settleExit = (exitError: Error) => {
        if (this.exited) return
        this.exited = true
        this.exitError = exitError
        this.controlAbort.abort(exitError)
        this.rejectBootstrap(exitError)
        this.rejectStartupResult(exitError)
        resolve()
        if (this.active && !this.shutdownStarted) {
          void this.handleUnexpectedExit(exitError).catch((cause) => {
            console.error(
              `[runtime-worker-supervisor] unexpected exit cleanup failed for ${this.options.scope.sessionId}`,
              cause,
            )
          })
        }
      }
      child.once('error', (error) => {
        settleExit(
          new Error(
            `runtime Worker process error for session ${this.options.scope.sessionId}: ${error.message}`,
            {
              cause: error,
            },
          ),
        )
      })
      child.once('exit', (code, signal) => {
        settleExit(
          new Error(
            `runtime Worker exited for session ${this.options.scope.sessionId}: code=${code ?? 'null'} signal=${signal ?? 'null'}`,
          ),
        )
      })
    })
    if (child.pid == null) {
      return this.fail(
        new Error(
          `runtime Worker spawned without a PID for session ${this.options.scope.sessionId}`,
        ),
      )
    }

    return child
  }

  private assertChildPid(pid: number): void {
    if (this.child?.pid !== pid) {
      throw new Error(
        `runtime Worker PID mismatch for session ${this.options.scope.sessionId}: expected=${this.child?.pid ?? 'none'} actual=${pid}`,
      )
    }
  }

  async shutdown<T>(closeRequest: () => Promise<T>): Promise<T> {
    if (this.shutdownPromise) return this.shutdownPromise as Promise<T>
    this.shutdownPromise = this.performShutdown(closeRequest)
    return this.shutdownPromise as Promise<T>
  }

  private async performShutdown<T>(closeRequest: () => Promise<T>): Promise<T> {
    this.shutdownStarted = true
    this.controlAbort.abort(
      new Error(`runtime Worker closing for session ${this.options.scope.sessionId}`),
    )
    const errors: unknown[] = []
    let result: T | undefined
    try {
      result = await closeRequest()
    } catch (error) {
      errors.push(error)
    }

    if (!this.exited && !(await this.waitForExit(this.closeGraceMs))) {
      try {
        if (!this.child?.kill('SIGTERM')) errors.push(new Error('worker SIGTERM was not delivered'))
      } catch (error) {
        errors.push(error)
      }
    }
    if (!this.exited && !(await this.waitForExit(this.signalGraceMs))) {
      try {
        if (!this.child?.kill('SIGKILL')) errors.push(new Error('worker SIGKILL was not delivered'))
      } catch (error) {
        errors.push(error)
      }
    }
    if (!this.exited && !(await this.waitForExit(this.reapTimeoutMs))) {
      errors.push(new Error(`worker reap timed out for session ${this.options.scope.sessionId}`))
    }

    try {
      await this.cleanupScope()
    } catch (error) {
      errors.push(error)
    }

    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'runtime Worker shutdown failed')
    return result as T
  }

  private async fail(error: unknown): Promise<never> {
    const primary = error instanceof Error ? error : new Error(String(error))
    const errors: unknown[] = [primary]

    if (this.child) {
      try {
        if (!this.child.kill('SIGKILL')) {
          errors.push(new Error('worker SIGKILL was not delivered'))
        }
      } catch (killError) {
        errors.push(killError)
      }
      if (this.exitPromise) {
        try {
          await this.withTimeout(
            this.exitPromise,
            this.reapTimeoutMs,
            `worker reap timed out for session ${this.options.scope.sessionId}`,
          )
        } catch (reapError) {
          errors.push(reapError)
        }
      }
    }

    try {
      await this.cleanupScope()
    } catch (scopeCleanupError) {
      if (scopeCleanupError instanceof AggregateError) errors.push(...scopeCleanupError.errors)
      else errors.push(scopeCleanupError)
    }

    if (errors.length === 1) throw primary
    throw new AggregateError(errors, `${primary.message}; worker cleanup failed`)
  }

  private handleUnexpectedExit(error: Error): Promise<void> {
    if (!this.unexpectedExitPromise) {
      this.unexpectedExitPromise = this.performUnexpectedExit(error)
    }
    return this.unexpectedExitPromise
  }

  private async performUnexpectedExit(error: Error): Promise<void> {
    const errors: unknown[] = []
    try {
      await this.cleanupScope()
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    try {
      await this.options.onUnexpectedExit?.(error)
    } catch (callbackError) {
      errors.push(callbackError)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1)
      throw new AggregateError(errors, 'runtime Worker unexpected exit cleanup failed')
  }

  private cleanupScope(): Promise<void> {
    if (!this.scopeCleanupPromise) {
      this.scopeCleanupPromise = (async () => {
        const errors: unknown[] = []
        try {
          this.cleanupOutcome = await drainAndCloseScope(this.options.scope)
        } catch (error) {
          errors.push(error)
        }
        try {
          await this.options.onScopeCleanup?.(this.options.scope.sessionId)
        } catch (error) {
          errors.push(error)
        }
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1)
          throw new AggregateError(errors, 'runtime Worker scope cleanup failed')
      })()
    }
    return this.scopeCleanupPromise
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return true
    if (!this.exitPromise) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
