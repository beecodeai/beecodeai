import type {
  AcceptanceEnvironment,
  AcceptanceError,
  AcceptanceProfile,
  AcceptanceRunRecord,
  AcceptanceTarget,
} from './acceptance-contract.js'
import type { AcceptanceRepository } from './acceptance-repository.js'
import { RpcError } from './errors.js'

export interface AcceptanceRunDriver {
  execute(run: AcceptanceRunRecord, signal: AbortSignal): Promise<void>
  cleanup(run: AcceptanceRunRecord, signal: AbortSignal): Promise<void>
}

interface EngineOptions {
  now?: () => number
  cleanupRetryMs?: number
}

const cancelledError: AcceptanceError = {
  code: 'RunCancelled',
  message: 'Acceptance run was cancelled',
}
const restartedError: AcceptanceError = {
  code: 'ServerRestarted',
  message: 'Server restarted while the acceptance run was active',
}

function executionError(error: unknown): AcceptanceError {
  return {
    code: 'AcceptanceEngineFailed',
    message: error instanceof Error ? error.message : 'Acceptance engine failed',
  }
}

function cleanupError(error: unknown): AcceptanceError {
  return {
    code: 'CleanupFailed',
    message: error instanceof Error ? error.message : 'Acceptance cleanup failed',
  }
}

export class AcceptanceEngine {
  private readonly controllers = new Map<number, AbortController>()
  private readonly cleanupControllers = new Map<number, AbortController>()
  private readonly drives = new Map<number, Promise<void>>()
  private readonly cleanupRetries = new Map<number, Promise<void>>()
  private readonly retryTimers = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly now: () => number
  private readonly cleanupRetryMs: number
  private stopping = false

  constructor(
    private readonly repository: AcceptanceRepository,
    private readonly driver: AcceptanceRunDriver,
    options: EngineOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.cleanupRetryMs = options.cleanupRetryMs ?? 5_000
  }

  async start(input: {
    profile: AcceptanceProfile
    rounds: 1 | 2
    targets: AcceptanceTarget[]
    environment: AcceptanceEnvironment
  }): Promise<AcceptanceRunRecord> {
    if (this.stopping) throw new Error('AcceptanceEngineStopped')
    const run = await this.repository.createRun({ ...input, now: this.now() })
    this.scheduleDrive(run.id)
    return run
  }

  async cancel(runId: number): Promise<AcceptanceRunRecord> {
    const run = await this.repository.requestCancel(runId, this.now())
    if (!run) throw new RpcError('ObjectNotFound', 'Acceptance run not found')
    if (run.status === 'cancelling') {
      this.controllers.get(runId)?.abort()
      if (!this.controllers.has(runId)) this.scheduleDrive(runId)
    }
    return run
  }

  async recoverForStartup(): Promise<void> {
    const frozen = await this.repository.freezeActiveRunForStartup(
      this.now(),
      restartedError,
      cancelledError,
    )
    const run = frozen ?? (await this.repository.getActiveRun())
    if (run?.status !== 'cleanup_pending') return
    if (frozen) await this.repository.failUnfinishedCases(run.id, restartedError, this.now())
    await this.updateSummary(run.id)
    await this.tryCleanup(run.id, run.error, true)
  }

  async stop(): Promise<void> {
    this.stopping = true
    for (const controller of this.controllers.values()) controller.abort()
    for (const controller of this.cleanupControllers.values()) controller.abort()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    await Promise.allSettled([...this.drives.values(), ...this.cleanupRetries.values()])
    this.controllers.clear()
    this.cleanupControllers.clear()
  }

  private scheduleDrive(runId: number): void {
    queueMicrotask(() => {
      if (this.stopping || this.drives.has(runId)) return
      const running = this.drive(runId).finally(() => {
        if (this.drives.get(runId) === running) this.drives.delete(runId)
      })
      this.drives.set(runId, running)
    })
  }

  private async drive(runId: number): Promise<void> {
    if (this.controllers.has(runId)) return
    const controller = new AbortController()
    this.controllers.set(runId, controller)
    let terminalError: AcceptanceError | null = null
    try {
      let run = await this.repository.getRun(runId)
      if (!run) return
      if (run.status === 'queued') {
        run = await this.repository.transitionRun(runId, ['queued'], 'running', this.now())
        if (!run) return
      }
      if (run.status === 'running') {
        try {
          await this.driver.execute(run, controller.signal)
        } catch (error) {
          terminalError = executionError(error)
        }
      }
      if (this.stopping) return
      run = await this.repository.getRun(runId)
      if (!run) return
      if (run.status === 'cancelling') terminalError = cancelledError
      if (run.status === 'running' || run.status === 'cancelling') {
        const next = terminalError
          ? await this.repository.transitionRun(
              runId,
              [run.status],
              'cleanup_pending',
              this.now(),
              terminalError,
            )
          : await this.repository.transitionRun(runId, [run.status], 'cleanup_pending', this.now())
        if (!next) return
        run = next
      }
      if (run.status !== 'cleanup_pending') return
      if (terminalError) await this.repository.failUnfinishedCases(runId, terminalError, this.now())
      await this.updateSummary(runId)
      await this.tryCleanup(runId, terminalError, true)
    } finally {
      if (this.controllers.get(runId) === controller) this.controllers.delete(runId)
    }
  }

  private async updateSummary(runId: number): Promise<void> {
    const cases = await this.repository.listCases(runId)
    await this.repository.replaceSummary(
      runId,
      {
        total: cases.length,
        passed: cases.filter((item) => item.status === 'passed').length,
        failed: cases.filter((item) => item.status === 'failed').length,
        formalEligible: false,
      },
      this.now(),
    )
  }

  private async tryCleanup(
    runId: number,
    terminalError: AcceptanceError | null,
    retry: boolean,
  ): Promise<void> {
    const run = await this.repository.getRun(runId)
    if (run?.status !== 'cleanup_pending') return
    const controller = new AbortController()
    this.cleanupControllers.set(runId, controller)
    try {
      await this.driver.cleanup(run, controller.signal)
      await this.repository.recordCleanupConfirmed(runId, this.now())
      if (terminalError) {
        await this.repository.transitionRun(
          runId,
          ['cleanup_pending'],
          'failed',
          this.now(),
          terminalError,
        )
      } else {
        await this.repository.transitionRun(runId, ['cleanup_pending'], 'completed', this.now())
      }
      await this.repository.pruneDetailedTerminalRuns(20, this.now())
    } catch (error) {
      if (this.stopping && controller.signal.aborted) return
      await this.repository.recordCleanupFailure(runId, cleanupError(error), this.now())
      if (this.stopping || !retry || this.retryTimers.has(runId)) return
      const timer = setTimeout(() => {
        this.retryTimers.delete(runId)
        if (this.stopping) return
        const cleanup = this.tryCleanup(runId, terminalError, true).finally(() => {
          if (this.cleanupRetries.get(runId) === cleanup) this.cleanupRetries.delete(runId)
        })
        this.cleanupRetries.set(runId, cleanup)
      }, this.cleanupRetryMs)
      timer.unref?.()
      this.retryTimers.set(runId, timer)
    } finally {
      if (this.cleanupControllers.get(runId) === controller) this.cleanupControllers.delete(runId)
    }
  }
}
