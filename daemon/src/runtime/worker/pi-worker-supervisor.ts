import type { RuntimeResourceScope, ScopeCleanupOutcome } from '../../resources/interface'
import { drainAndCloseScope } from '../../resources/scope-cleanup'

export interface WorkerChild {
  pid?: number
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (error: Error) => void): this
}

export interface RuntimeWorkerSupervisorOptions {
  scope: Pick<RuntimeResourceScope, 'sessionId' | 'attachPid' | 'waitUntilEmpty' | 'kill' | 'close'>
  spawn(): WorkerChild
  onUnexpectedExit?(error: Error): void | Promise<void>
  onMessageCommitted?(committedThrough: number): void
  onScopeCleanup?(sessionId: string): void
  readyTimeoutMs?: number
  reapTimeoutMs?: number
  closeGraceMs?: number
  signalGraceMs?: number
}

/**
 * Owns the bootstrap process boundary for one managed runtime Worker.
 *
 * A worker may not execute Pi code until this class has attached its root PID to
 * the session scope. Any failure before that boundary is fail-closed.
 */
export class RuntimeWorkerSupervisor {
  private child: WorkerChild | undefined
  private readyPort: number | undefined
  private readonly readyPromise: Promise<number>
  private resolveReady!: (port: number) => void
  private rejectReady!: (error: Error) => void
  private exitPromise: Promise<void> | undefined
  private readonly readyTimeoutMs: number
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

  constructor(private readonly options: RuntimeWorkerSupervisorOptions) {
    this.readyTimeoutMs = options.readyTimeoutMs ?? 10_000
    this.reapTimeoutMs = options.reapTimeoutMs ?? 2_000
    this.closeGraceMs = options.closeGraceMs ?? 2_000
    this.signalGraceMs = options.signalGraceMs ?? 1_000
    this.readyPromise = new Promise<number>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    // The worker can exit while spawnBootstrap() is still handling attach cleanup,
    // before startWhenReady() begins awaiting this promise. Mark the rejection as
    // observed without changing the promise consumed by startWhenReady().
    void this.readyPromise.catch(() => undefined)
  }

  get controlSignal(): AbortSignal {
    return this.controlAbort.signal
  }

  getCleanupOutcome(): ScopeCleanupOutcome | undefined {
    return this.cleanupOutcome
  }

  reportReady(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`invalid worker port for session ${this.options.scope.sessionId}: ${port}`)
    }
    if (this.readyPort !== undefined) {
      if (this.readyPort !== port) {
        throw new Error(
          `conflicting ready port for session ${this.options.scope.sessionId}: ${this.readyPort} != ${port}`,
        )
      }
      return
    }
    this.readyPort = port
    this.resolveReady(port)
  }

  /** Queue startup commits until the daemon has installed its readonly projector. */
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

  async startWhenReady<T>(
    onStart: (port: number) => Promise<T>,
    allowExitedResult: (result: T) => boolean = () => false,
  ): Promise<T> {
    await this.spawnBootstrap()
    const port = await this.withTimeout(
      this.readyPromise,
      this.readyTimeoutMs,
      `worker ready timed out for session ${this.options.scope.sessionId}`,
    )
    const result = await onStart(port)
    if (this.exited && !allowExitedResult(result)) {
      throw new Error(
        `runtime Worker exited while starting session ${this.options.scope.sessionId}`,
      )
    }
    if (!this.exited) this.started = true
    return result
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

  async spawnBootstrap(): Promise<WorkerChild> {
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
        this.rejectReady(exitError)
        resolve()
        if (this.active && !this.shutdownStarted) void this.handleUnexpectedExit(exitError)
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

    try {
      await this.options.scope.attachPid(child.pid)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      return this.fail(new Error(`attach worker pid=${child.pid} failed: ${message}`, { cause }))
    }
    return child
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
    if (errors.length > 0) {
      console.error(
        `[pi-worker-supervisor] unexpected exit cleanup failed for ${this.options.scope.sessionId}`,
        new AggregateError(errors),
      )
    }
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
          this.options.onScopeCleanup?.(this.options.scope.sessionId)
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

/** Compatibility exports for the already-shipped Pi path and its focused tests. */
export {
  RuntimeWorkerSupervisor as PiWorkerSupervisor,
  type RuntimeWorkerSupervisorOptions as PiWorkerSupervisorOptions,
}
