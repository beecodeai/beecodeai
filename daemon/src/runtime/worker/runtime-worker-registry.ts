import type { RuntimeWorkerSupervisor } from './runtime-worker-supervisor'

type CallbackTarget = Pick<RuntimeWorkerSupervisor, 'reportReady' | 'reportCommitted'>

/** In-memory ownership map for callbacks from managed runtime Workers. */
export class RuntimeWorkerRegistry {
  private readonly workers = new Map<string, CallbackTarget>()

  register(sessionId: string, supervisor: CallbackTarget): void {
    if (this.workers.has(sessionId)) {
      throw new Error(`runtime worker already registered for session ${sessionId}`)
    }
    this.workers.set(sessionId, supervisor)
  }

  unregister(sessionId: string): void {
    this.workers.delete(sessionId)
  }

  reportReady(sessionId: string, port: number): void {
    const supervisor = this.workers.get(sessionId)
    if (!supervisor) throw new Error(`runtime worker not found for session ${sessionId}`)
    supervisor.reportReady(port)
  }

  reportCommitted(sessionId: string, committedThrough: number): void {
    const supervisor = this.workers.get(sessionId)
    if (!supervisor) throw new Error(`runtime worker not found for session ${sessionId}`)
    supervisor.reportCommitted(committedThrough)
  }
}

export const runtimeWorkerRegistry = new RuntimeWorkerRegistry()
