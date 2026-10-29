import {
  RuntimeWorkerFaultInjectionUnavailableError,
  type RuntimeWorkerSupervisor,
} from './runtime-worker-supervisor'
import type { WorkerStartConfig, WorkerStartupResult } from './worker-protocol'

type CallbackTarget = Pick<
  RuntimeWorkerSupervisor,
  | 'attach'
  | 'bootstrap'
  | 'reportStartupResult'
  | 'reportCommitted'
  | 'reportInterruptUnsettled'
  | 'terminateForAcceptance'
>

export interface RuntimeWorkerOwnership {
  readonly sessionId: number
  readonly instanceId: string
}

interface WorkerEntry {
  readonly instanceId: string
  readonly supervisor: CallbackTarget
}

/** In-memory ownership map for callbacks from managed runtime Workers. */
export class RuntimeWorkerRegistry {
  private readonly workers = new Map<number, WorkerEntry>()

  register(
    sessionId: number,
    supervisor: CallbackTarget,
    instanceId: string,
  ): RuntimeWorkerOwnership {
    if (this.workers.has(sessionId)) {
      throw new Error(`runtime worker already registered for session ${sessionId}`)
    }
    this.workers.set(sessionId, { instanceId, supervisor })
    return { sessionId, instanceId }
  }

  unregister(sessionId: number, instanceId: string): boolean {
    const entry = this.workers.get(sessionId)
    if (!entry || entry.instanceId !== instanceId) return false
    this.workers.delete(sessionId)
    return true
  }

  /** Any managed engine Worker is running; used before replacing shared Git files. */
  hasActive(): boolean {
    return this.workers.size > 0
  }

  ownership(sessionId: number): RuntimeWorkerOwnership | undefined {
    const entry = this.workers.get(sessionId)
    return entry && { sessionId, instanceId: entry.instanceId }
  }

  async terminateForAcceptance(
    sessionId: number,
    expectedInstanceId?: string,
  ): Promise<RuntimeWorkerOwnership> {
    const entry = this.workers.get(sessionId)
    if (!entry)
      throw new RuntimeWorkerFaultInjectionUnavailableError(
        `runtime worker not found for session ${sessionId}`,
      )
    if (expectedInstanceId !== undefined && entry.instanceId !== expectedInstanceId) {
      throw new RuntimeWorkerFaultInjectionUnavailableError(
        `runtime worker instance changed for session ${sessionId}`,
      )
    }
    await entry.supervisor.terminateForAcceptance()
    return { sessionId, instanceId: entry.instanceId }
  }

  private get(sessionId: number, instanceId: string): CallbackTarget {
    const entry = this.workers.get(sessionId)
    if (!entry || entry.instanceId !== instanceId) {
      throw new Error(`runtime worker not found for session ${sessionId} instance ${instanceId}`)
    }
    return entry.supervisor
  }

  attach(sessionId: number, pid: number, instanceId: string): Promise<void> {
    return this.get(sessionId, instanceId).attach(pid)
  }

  bootstrap(sessionId: number, port: number, instanceId: string): Promise<WorkerStartConfig> {
    return this.get(sessionId, instanceId).bootstrap(port)
  }

  reportStartupResult(sessionId: number, result: WorkerStartupResult, instanceId: string): void {
    this.get(sessionId, instanceId).reportStartupResult(result)
  }

  reportCommitted(sessionId: number, committedThrough: number, instanceId: string): void {
    this.get(sessionId, instanceId).reportCommitted(committedThrough)
  }

  reportInterruptUnsettled(sessionId: number, instanceId: string): void {
    this.get(sessionId, instanceId).reportInterruptUnsettled()
  }
}

export const runtimeWorkerRegistry = new RuntimeWorkerRegistry()
