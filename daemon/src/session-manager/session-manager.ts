import { RpcError } from '../errors'
import { ManagedRuntimeTerminatedError } from './managed-runtime-adapter'

export type PublicSessionStatus =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'ended'
  | 'failed'

export interface PreparedRuntime {
  close(reason: string): Promise<void>
  status(): 'idle' | 'turn_running'
}

export interface EnsureSessionRequest {
  session_id: string
  task_id: string
  agent_id: string
}

export interface StopSessionRequest {
  session_id: string
  reason: string
}

interface SessionEntry extends EnsureSessionRequest {
  state: 'preparing' | 'active' | 'stopping' | 'terminal'
  runtime: PreparedRuntime | null
  background: Promise<void>
  stopPromise: Promise<{ status: 'stopped' }> | null
  abort: AbortController
  stoppingTerminal: 'ended' | 'failed' | null
  terminal: null | {
    last_status: 'ended' | 'failed'
    ended_at: number
    ended_reason: string
  }
}

export interface SessionManagerOptions {
  prepare(request: EnsureSessionRequest, signal: AbortSignal): Promise<PreparedRuntime>
  now?: () => number
  onStatusChanged?(sessionId: string, status: PublicSessionStatus): void
  onEventsAvailable?(request: EnsureSessionRequest): void
  onSessionClosing?(sessionId: string): void
}

export class SessionManager {
  private readonly entries = new Map<string, SessionEntry>()
  private readonly prepare: SessionManagerOptions['prepare']
  private readonly now: () => number
  private accepting = true
  private readonly onStatusChanged: NonNullable<SessionManagerOptions['onStatusChanged']>
  private readonly onEventsAvailable: NonNullable<SessionManagerOptions['onEventsAvailable']>
  private readonly onSessionClosing: NonNullable<SessionManagerOptions['onSessionClosing']>

  constructor(options: SessionManagerOptions) {
    this.prepare = options.prepare
    this.now = options.now ?? Date.now
    this.onStatusChanged = options.onStatusChanged ?? (() => undefined)
    this.onEventsAvailable = options.onEventsAvailable ?? (() => undefined)
    this.onSessionClosing = options.onSessionClosing ?? (() => undefined)
  }

  async ensure(
    request: EnsureSessionRequest,
  ): Promise<
    | { status: 'accepted'; last_status: 'preparing' }
    | { status: 'already_exists'; last_status: 'idle' | 'turn_running' }
  > {
    if (!this.accepting) throw new RpcError('SessionUnavailable', 'Daemon Sessions are draining')
    const existing = this.entries.get(request.session_id)
    if (existing) {
      this.assertSameRelationship(existing, request)
      if (existing.state === 'preparing') return { status: 'accepted', last_status: 'preparing' }
      if (existing.state === 'active' && existing.runtime)
        return { status: 'already_exists', last_status: existing.runtime.status() }
      throw new RpcError('SessionUnavailable', `Session ${request.session_id} cannot be ensured`)
    }

    const abort = new AbortController()
    const entry: SessionEntry = {
      ...request,
      state: 'preparing',
      runtime: null,
      background: Promise.resolve(),
      stopPromise: null,
      stoppingTerminal: null,
      terminal: null,
      abort,
    }
    const background = this.runPrepare(entry, abort.signal)
    entry.background = background
    this.entries.set(request.session_id, entry)
    this.onStatusChanged(request.session_id, 'preparing')
    return { status: 'accepted', last_status: 'preparing' }
  }

  eventsAvailable(sessionId: string): { accepted: true } {
    const entry = this.entries.get(sessionId)
    if (!entry || (entry.state !== 'preparing' && entry.state !== 'active'))
      throw new RpcError('SessionNotFound', `Session ${sessionId} is not available`)
    this.onEventsAvailable({
      session_id: entry.session_id,
      task_id: entry.task_id,
      agent_id: entry.agent_id,
    })
    return { accepted: true }
  }

  stop(request: StopSessionRequest): Promise<{ status: 'stopped' | 'already_stopped' }> {
    const entry = this.entries.get(request.session_id)
    if (!entry) return Promise.resolve({ status: 'already_stopped' })
    if (entry.state === 'terminal') return Promise.resolve({ status: 'already_stopped' })
    if (entry.stopPromise) return entry.stopPromise
    entry.state = 'stopping'
    this.onSessionClosing(entry.session_id)
    entry.abort.abort()
    const stopping = this.performStop(entry, request.reason)
    entry.stopPromise = stopping
    void stopping.catch(() => {
      if (entry.stopPromise === stopping) entry.stopPromise = null
    })
    return stopping
  }

  observeRuntimeStatus(sessionId: string, status: 'idle' | 'turn_running'): void {
    const entry = this.entries.get(sessionId)
    if (entry?.state !== 'active' || !entry.runtime) return
    this.onStatusChanged(sessionId, status)
  }

  observeRuntimeTerminal(sessionId: string, _reason: string, failed = false): void {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state === 'terminal' || entry.state === 'stopping') return
    this.onSessionClosing(entry.session_id)
    entry.runtime = null
    entry.state = 'terminal'
    entry.terminal = {
      last_status: failed ? 'failed' : 'ended',
      ended_at: this.now(),
      ended_reason: failed ? 'runtime_failed' : 'runtime_ended',
    }
    this.onStatusChanged(sessionId, entry.terminal.last_status)
  }

  async failRuntime(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state === 'terminal') return
    if (entry.state === 'stopping' && entry.stoppingTerminal !== 'failed') return
    entry.state = 'stopping'
    entry.stoppingTerminal = 'failed'
    this.onSessionClosing(entry.session_id)
    entry.abort.abort()
    await entry.background
    if (entry.runtime) await entry.runtime.close('runtime_failed')
    this.publishTerminal(entry, 'failed', 'runtime_failed')
  }

  status(sessionIds: string[]): {
    sessions: Array<{
      session_id: string
      runtime_present: boolean
      last_status: PublicSessionStatus
      ended_at?: number
      ended_reason?: string
    }>
  } {
    return {
      sessions: sessionIds.map((sessionId) => {
        const entry = this.entries.get(sessionId)
        if (!entry)
          return { session_id: sessionId, runtime_present: false, last_status: 'not_running' }
        if (entry.terminal)
          return {
            session_id: sessionId,
            runtime_present: false,
            last_status: entry.terminal.last_status,
            ended_at: entry.terminal.ended_at,
            ended_reason: entry.terminal.ended_reason,
          }
        if (entry.runtime)
          return {
            session_id: sessionId,
            runtime_present: true,
            last_status: entry.runtime.status(),
          }
        return { session_id: sessionId, runtime_present: false, last_status: 'preparing' }
      }),
    }
  }

  beginDrain(): void {
    this.accepting = false
  }

  listSessionIds(): string[] {
    return [...this.entries.keys()].sort()
  }

  listRuntimeSessionIds(): string[] {
    return [...this.entries.values()]
      .filter((entry) => entry.state !== 'terminal')
      .map((entry) => entry.session_id)
      .sort()
  }

  acknowledgeStatus(sessionId: string, observedStatus: PublicSessionStatus): void {
    const entry = this.entries.get(sessionId)
    if (!entry?.terminal) return
    if (entry.terminal.last_status !== observedStatus)
      throw new Error(`Status acknowledgement mismatch for session ${sessionId}`)
    this.entries.delete(sessionId)
  }

  waitForBackground(sessionId: string): Promise<void> {
    return this.entries.get(sessionId)?.background ?? Promise.resolve()
  }

  private async runPrepare(entry: SessionEntry, signal: AbortSignal): Promise<void> {
    try {
      const runtime = await this.prepare(
        { session_id: entry.session_id, task_id: entry.task_id, agent_id: entry.agent_id },
        signal,
      )
      if (entry.state !== 'preparing') {
        entry.runtime = runtime
        return
      }
      entry.runtime = runtime
      entry.state = 'active'
      this.onStatusChanged(entry.session_id, runtime.status())
      this.onEventsAvailable({
        session_id: entry.session_id,
        task_id: entry.task_id,
        agent_id: entry.agent_id,
      })
    } catch {
      if (entry.state === 'stopping' && signal.aborted) return
      entry.state = 'terminal'
      entry.terminal = {
        last_status: 'failed',
        ended_at: this.now(),
        ended_reason: 'prepare_failed',
      }
      this.onStatusChanged(entry.session_id, 'failed')
    }
  }

  private async performStop(entry: SessionEntry, reason: string): Promise<{ status: 'stopped' }> {
    const endedReason =
      reason === 'computer_deleted' || reason === 'daemon_shutdown' ? reason : 'stopped'
    await entry.background
    if (entry.runtime) {
      try {
        await entry.runtime.close(reason)
      } catch (error) {
        if (error instanceof ManagedRuntimeTerminatedError) {
          this.publishTerminal(entry, 'failed', 'runtime_failed')
          throw error.cause
        }
        throw error
      }
    }
    if (entry.stoppingTerminal === 'failed') {
      this.publishTerminal(entry, 'failed', 'runtime_failed')
    } else {
      this.publishTerminal(entry, 'ended', endedReason)
    }
    return { status: 'stopped' }
  }

  private publishTerminal(entry: SessionEntry, status: 'ended' | 'failed', reason: string): void {
    entry.runtime = null
    entry.state = 'terminal'
    entry.terminal = { last_status: status, ended_at: this.now(), ended_reason: reason }
    this.onStatusChanged(entry.session_id, status)
  }

  private assertSameRelationship(entry: SessionEntry, request: EnsureSessionRequest): void {
    if (entry.task_id !== request.task_id || entry.agent_id !== request.agent_id)
      throw new RpcError(
        'SessionUnavailable',
        `Session ${request.session_id} relationship does not match`,
      )
  }
}
