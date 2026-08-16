import type { RuntimeWorkerSupervisor } from './runtime-worker-supervisor'
import type { WorkerStartConfig, WorkerStartupResult } from './worker-protocol'

type CallbackTarget = Pick<
  RuntimeWorkerSupervisor,
  'attach' | 'bootstrap' | 'reportStartupResult' | 'reportCommitted'
>

/** In-memory ownership map for callbacks from managed runtime Workers. */
export class RuntimeWorkerRegistry {
  private readonly workers = new Map<number, CallbackTarget>()

  register(sessionId: number, supervisor: CallbackTarget): void {
    if (this.workers.has(sessionId)) {
      throw new Error(`runtime worker already registered for session ${sessionId}`)
    }
    this.workers.set(sessionId, supervisor)
  }

  unregister(sessionId: number): void {
    this.workers.delete(sessionId)
  }

  attach(sessionId: number, pid: number): Promise<void> {
    const supervisor = this.workers.get(sessionId)
    if (!supervisor) throw new Error(`runtime worker not found for session ${sessionId}`)
    return supervisor.attach(pid)
  }

  bootstrap(sessionId: number, pid: number, port: number): Promise<WorkerStartConfig> {
    const supervisor = this.workers.get(sessionId)
    if (!supervisor) throw new Error(`runtime worker not found for session ${sessionId}`)
    return supervisor.bootstrap(pid, port)
  }

  reportStartupResult(sessionId: number, result: WorkerStartupResult): void {
    const supervisor = this.workers.get(sessionId)
    if (!supervisor) throw new Error(`runtime worker not found for session ${sessionId}`)
    supervisor.reportStartupResult(result)
  }

  reportCommitted(sessionId: number, committedThrough: number): void {
    const supervisor = this.workers.get(sessionId)
    if (!supervisor) throw new Error(`runtime worker not found for session ${sessionId}`)
    supervisor.reportCommitted(committedThrough)
  }
}

export const runtimeWorkerRegistry = new RuntimeWorkerRegistry()
