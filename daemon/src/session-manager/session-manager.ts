import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { RpcError } from '../errors'
import type { RuntimeContextUsageResult } from '../runtime/interface'
import type { SequencedEvent, SessionStreamBuffer } from '../session/buffer'
import type { SessionMessageEvent } from '../session/message-event'
import { sequencedEventToSessionMessageEvent } from '../session/message-event'
import { SessionMessageReader } from '../session/message-store/sqlite-store'
import { normalizedSessionMessageToSequencedEvent } from '../session/normalized-message-event'
import { ManagedRuntimeTerminatedError } from './managed-runtime-adapter'
import { cleanupSessionAssets, type SessionCleanupAssets } from './session-cleanup'

export type PublicSessionStatus =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'ended'
  | 'failed'

export interface PreparedRuntime {
  close(reason: string): Promise<void>
  interrupt?(): Promise<void>
  getContextUsage?(): Promise<RuntimeContextUsageResult>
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
  resolveMessageStorePath?(sessionId: string, relationship?: EnsureSessionRequest): Promise<string>
  resolveLiveBuffer?(sessionId: string): SessionStreamBuffer | undefined
  resolveCleanupAssets?(
    sessionId: string,
    relationship?: EnsureSessionRequest,
  ): Promise<SessionCleanupAssets>
  cleanupAssets?(assets: SessionCleanupAssets): Promise<void>
  resolveGitStatus?(sessionId: string, relationship?: EnsureSessionRequest): Promise<unknown>
  resolveWorkdir?(sessionId: string, relationship?: EnsureSessionRequest): Promise<string>
  operationDeadlineMs?: number
  messageStoreBusyTimeoutMs?: number
}

function isSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error ? String(error.code) : ''
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
}

function isPathWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export class SessionManager {
  private readonly entries = new Map<string, SessionEntry>()
  private readonly cleanupReservations = new Set<string>()
  private readonly messageUsers = new Map<string, number>()
  private readonly operationLanes = new Map<string, Promise<void>>()
  private readonly prepare: SessionManagerOptions['prepare']
  private readonly now: () => number
  private accepting = true
  private readonly onStatusChanged: NonNullable<SessionManagerOptions['onStatusChanged']>
  private readonly onEventsAvailable: NonNullable<SessionManagerOptions['onEventsAvailable']>
  private readonly onSessionClosing: NonNullable<SessionManagerOptions['onSessionClosing']>
  private readonly resolveMessageStorePath?: SessionManagerOptions['resolveMessageStorePath']
  private readonly resolveLiveBuffer?: SessionManagerOptions['resolveLiveBuffer']
  private readonly resolveCleanupAssets?: SessionManagerOptions['resolveCleanupAssets']
  private readonly cleanupAssets: NonNullable<SessionManagerOptions['cleanupAssets']>
  private readonly resolveGitStatus?: SessionManagerOptions['resolveGitStatus']
  private readonly resolveWorkdir?: SessionManagerOptions['resolveWorkdir']
  private readonly operationDeadlineMs: number
  private readonly messageStoreBusyTimeoutMs: number

  constructor(options: SessionManagerOptions) {
    this.prepare = options.prepare
    this.now = options.now ?? Date.now
    this.onStatusChanged = options.onStatusChanged ?? (() => undefined)
    this.onEventsAvailable = options.onEventsAvailable ?? (() => undefined)
    this.onSessionClosing = options.onSessionClosing ?? (() => undefined)
    this.resolveMessageStorePath = options.resolveMessageStorePath
    this.resolveLiveBuffer = options.resolveLiveBuffer
    this.resolveCleanupAssets = options.resolveCleanupAssets
    this.cleanupAssets = options.cleanupAssets ?? cleanupSessionAssets
    this.resolveGitStatus = options.resolveGitStatus
    this.resolveWorkdir = options.resolveWorkdir
    this.operationDeadlineMs = options.operationDeadlineMs ?? 5_000
    this.messageStoreBusyTimeoutMs = options.messageStoreBusyTimeoutMs ?? 250
  }

  async ensure(
    request: EnsureSessionRequest,
  ): Promise<
    | { status: 'accepted'; last_status: 'preparing' }
    | { status: 'already_exists'; last_status: 'idle' | 'turn_running' }
  > {
    if (!this.accepting) throw new RpcError('SessionUnavailable', 'Daemon Sessions are draining')
    if (this.cleanupReservations.has(request.session_id))
      throw new RpcError('SessionUnavailable', `Session ${request.session_id} is being cleaned`)
    const existing = this.entries.get(request.session_id)
    if (existing) {
      this.assertSameRelationship(existing, request)
      if (existing.state === 'preparing') return { status: 'accepted', last_status: 'preparing' }
      if (existing.state === 'active' && existing.runtime)
        return {
          status: 'already_exists',
          last_status: existing.runtime.status(),
        }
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

  private acquireMessageUser(sessionId: string): () => void {
    if (this.cleanupReservations.has(sessionId))
      throw new RpcError('SessionUnavailable', `Session ${sessionId} is being cleaned`)
    this.messageUsers.set(sessionId, (this.messageUsers.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.messageUsers.get(sessionId) ?? 1) - 1
      if (remaining === 0) this.messageUsers.delete(sessionId)
      else this.messageUsers.set(sessionId, remaining)
    }
  }

  private runInOperationLane<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    if (this.cleanupReservations.has(sessionId))
      throw new RpcError('SessionUnavailable', `Session ${sessionId} is being cleaned`)
    const previous = this.operationLanes.get(sessionId)
    const result = previous ? previous.then(operation) : operation()
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    this.operationLanes.set(sessionId, settled)
    void settled.finally(() => {
      if (this.operationLanes.get(sessionId) === settled) this.operationLanes.delete(sessionId)
    })
    return result
  }

  private async withOutcomeDeadline<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new RpcError('OutcomeUnknown', `${label} outcome is unknown`)),
            this.operationDeadlineMs,
          )
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async interrupt(sessionId: string): Promise<{ interrupted: true }> {
    const operation = this.runInOperationLane(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry?.state !== 'active' || !entry.runtime)
        throw new RpcError('SessionUnavailable', `Session ${sessionId} is not active`)
      if (entry.runtime.status() !== 'turn_running')
        throw new RpcError('SessionUnavailable', `Session ${sessionId} has no running turn`)
      if (!entry.runtime.interrupt)
        throw new RpcError('SessionUnavailable', `Session ${sessionId} cannot be interrupted`)
      await entry.runtime.interrupt()
      return { interrupted: true as const }
    })
    return this.withOutcomeDeadline(operation, `Interrupt for Session ${sessionId}`)
  }

  closeLocal(
    sessionId: string,
    reason: 'close' | 'abandon',
  ): Promise<{ status: 'stopped' | 'already_stopped' }> {
    const operation = this.runInOperationLane(sessionId, () =>
      this.stopDirect({ session_id: sessionId, reason }),
    )
    return this.withOutcomeDeadline(operation, `${reason} for Session ${sessionId}`)
  }

  contextUsage(sessionId: string): Promise<RuntimeContextUsageResult> {
    const operation = this.runInOperationLane(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry?.state !== 'active' || !entry.runtime)
        throw new RpcError('SessionUnavailable', `Session ${sessionId} is not active`)
      if (!entry.runtime.getContextUsage)
        return {
          status: 'unavailable' as const,
          reason: 'sdk_not_supported' as const,
          message: 'Runtime does not support context usage',
        }
      return entry.runtime.getContextUsage()
    })
    return this.withOutcomeDeadline(operation, `Context usage for Session ${sessionId}`)
  }

  workdir(sessionId: string): Promise<string> {
    const operation = this.runInOperationLane(sessionId, async () => {
      if (!this.resolveWorkdir)
        throw new RpcError('SessionNotFound', `Session ${sessionId} is not available`)
      const entry = this.entries.get(sessionId)
      const relationship = entry
        ? {
            session_id: entry.session_id,
            task_id: entry.task_id,
            agent_id: entry.agent_id,
          }
        : undefined
      return this.resolveWorkdir(sessionId, relationship)
    })
    return this.withOutcomeDeadline(operation, `Workdir resolution for Session ${sessionId}`)
  }

  gitStatus(sessionId: string): Promise<unknown> {
    const operation = this.runInOperationLane(sessionId, async () => {
      if (!this.resolveGitStatus)
        throw new RpcError('SessionNotFound', `Session ${sessionId} is not available`)
      const entry = this.entries.get(sessionId)
      const relationship = entry
        ? {
            session_id: entry.session_id,
            task_id: entry.task_id,
            agent_id: entry.agent_id,
          }
        : undefined
      return this.resolveGitStatus(sessionId, relationship)
    })
    return this.withOutcomeDeadline(operation, `Git status for Session ${sessionId}`)
  }

  async cleanup(sessionId: string): Promise<{ status: 'cleaned' }> {
    const targetEntry = this.entries.get(sessionId)
    if (
      (targetEntry && targetEntry.state !== 'terminal') ||
      this.cleanupReservations.has(sessionId) ||
      this.operationLanes.has(sessionId)
    )
      throw new RpcError('SessionUnavailable', `Session ${sessionId} is still active`)
    const buffer = this.resolveLiveBuffer?.(sessionId)
    if (buffer && buffer.listenerCount > 0)
      throw new RpcError('SessionUnavailable', `Session ${sessionId} still has active streams`)
    if ((this.messageUsers.get(sessionId) ?? 0) > 0)
      throw new RpcError('SessionUnavailable', `Session ${sessionId} still has active readers`)
    if (!this.resolveCleanupAssets)
      throw new RpcError('SessionNotFound', `Session ${sessionId} is not available`)
    this.cleanupReservations.add(sessionId)
    try {
      const targetRelationship = targetEntry
        ? {
            session_id: targetEntry.session_id,
            task_id: targetEntry.task_id,
            agent_id: targetEntry.agent_id,
          }
        : undefined
      const assets = await this.resolveCleanupAssets(sessionId, targetRelationship)
      for (const entry of this.entries.values()) {
        if (entry.session_id === sessionId || entry.state === 'terminal') continue
        const relationship = {
          session_id: entry.session_id,
          task_id: entry.task_id,
          agent_id: entry.agent_id,
        }
        const referenced = await this.resolveCleanupAssets(entry.session_id, relationship)
        if (
          assets.workdirDeletePath &&
          isPathWithin(assets.workdirDeletePath, referenced.workdirReferencePath)
        )
          throw new RpcError(
            'SessionUnavailable',
            `Session workdir is still referenced by ${entry.session_id}`,
          )
      }
      await this.cleanupAssets(assets)
      return { status: 'cleaned' }
    } finally {
      this.cleanupReservations.delete(sessionId)
    }
  }

  async messages(params: {
    session_id: string
    after_seq: number
    before_seq?: number
    limit: number
  }): Promise<{ events: unknown[]; next_cursor: number; has_more: boolean }> {
    const releaseMessageUser = this.acquireMessageUser(params.session_id)
    try {
      if (!this.resolveMessageStorePath)
        throw new RpcError('SessionNotFound', `Session ${params.session_id} is not available`)
      const entry = this.entries.get(params.session_id)
      const relationship = entry
        ? {
            session_id: entry.session_id,
            task_id: entry.task_id,
            agent_id: entry.agent_id,
          }
        : undefined
      const path = await this.resolveMessageStorePath(params.session_id, relationship)
      if (!existsSync(path))
        throw new RpcError('MessageStoreNotFound', `Message Store not found: ${params.session_id}`)
      let reader: SessionMessageReader
      try {
        reader = new SessionMessageReader(params.session_id, path, this.messageStoreBusyTimeoutMs)
      } catch (error) {
        if (isSqliteLockError(error))
          throw new RpcError(
            'OutcomeUnknown',
            `Message Store lock outcome is unknown: ${String(error)}`,
          )
        throw new RpcError('InternalError', `Failed to open Message Store: ${String(error)}`)
      }
      try {
        const page = reader.listNormalizedRange({
          afterSeq: params.after_seq,
          beforeSeq: params.before_seq,
          limit: params.limit,
        })
        const events = page.messages.map((message) => {
          const event = sequencedEventToSessionMessageEvent(
            normalizedSessionMessageToSequencedEvent(message),
          )
          if (!event)
            throw new Error(`normalized message ${message.seq} has no SessionMessageEvent`)
          return event
        })
        return {
          events,
          next_cursor: page.messages.at(-1)?.seq ?? params.after_seq,
          has_more: page.hasMore,
        }
      } catch (error) {
        if (error instanceof RpcError) throw error
        if (isSqliteLockError(error))
          throw new RpcError(
            'OutcomeUnknown',
            `Message Store lock outcome is unknown: ${String(error)}`,
          )
        throw new RpcError('InternalError', `Failed to read Message Store: ${String(error)}`)
      } finally {
        reader.close()
      }
    } finally {
      releaseMessageUser()
    }
  }

  async openMessageStream(params: { session_id: string; after_seq: number }): Promise<{
    events: AsyncIterable<SessionMessageEvent>
    close(): void
  }> {
    const releaseMessageUser = this.acquireMessageUser(params.session_id)
    if (!this.resolveMessageStorePath) {
      releaseMessageUser()
      throw new RpcError('SessionNotFound', `Session ${params.session_id} is not available`)
    }
    const entry = this.entries.get(params.session_id)
    const relationship = entry
      ? {
          session_id: entry.session_id,
          task_id: entry.task_id,
          agent_id: entry.agent_id,
        }
      : undefined
    let path: string
    try {
      path = await this.resolveMessageStorePath(params.session_id, relationship)
    } catch (error) {
      releaseMessageUser()
      throw error
    }
    if (!existsSync(path)) {
      releaseMessageUser()
      throw new RpcError('MessageStoreNotFound', `Message Store not found: ${params.session_id}`)
    }

    let reader: SessionMessageReader
    try {
      reader = new SessionMessageReader(params.session_id, path, this.messageStoreBusyTimeoutMs)
    } catch (error) {
      releaseMessageUser()
      if (isSqliteLockError(error))
        throw new RpcError(
          'OutcomeUnknown',
          `Message Store lock outcome is unknown: ${String(error)}`,
        )
      throw new RpcError('InternalError', `Failed to open Message Store: ${String(error)}`)
    }

    const buffer = this.resolveLiveBuffer?.(params.session_id)
    const liveQueue: SequencedEvent[] = []
    const output: SessionMessageEvent[] = []
    const waiters: Array<(value: IteratorResult<SessionMessageEvent>) => void> = []
    let replaying = true
    let closed = false
    let lastSentSeq = params.after_seq
    const push = (event: SessionMessageEvent) => {
      if (closed || event.seq <= lastSentSeq) return
      lastSentSeq = event.seq
      const waiter = waiters.shift()
      if (waiter) waiter({ done: false, value: event })
      else output.push(event)
    }
    const listener = (event: SequencedEvent) => {
      if (closed || event.seq <= lastSentSeq) return
      if (replaying) {
        if (liveQueue.length >= 1_024) {
          close()
          return
        }
        liveQueue.push(event)
        return
      }
      try {
        const projected = sequencedEventToSessionMessageEvent(event)
        if (projected) push(projected)
      } catch (error) {
        console.error(`[session-message-stream] live serialization failed: ${String(error)}`)
        close()
      }
    }
    const close = () => {
      if (closed) return
      closed = true
      buffer?.removeListener(listener)
      reader.close()
      releaseMessageUser()
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined })
    }

    if (buffer && !buffer.completed) buffer.addListener(listener)
    try {
      const replay = reader.listNormalizedAfter(params.after_seq)
      for (const message of replay) {
        const event = sequencedEventToSessionMessageEvent(
          normalizedSessionMessageToSequencedEvent(message),
        )
        if (!event) throw new Error(`normalized message ${message.seq} has no SessionMessageEvent`)
        push(event)
      }
      liveQueue.sort((a, b) => a.seq - b.seq)
      for (const event of liveQueue) {
        const projected = sequencedEventToSessionMessageEvent(event)
        if (projected) push(projected)
      }
      replaying = false
      if (!buffer || buffer.completed) close()
    } catch (error) {
      close()
      if (isSqliteLockError(error))
        throw new RpcError(
          'OutcomeUnknown',
          `Message Store lock outcome is unknown: ${String(error)}`,
        )
      throw new RpcError('InternalError', `Failed to read Message Store: ${String(error)}`)
    }

    return {
      events: {
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              const event = output.shift()
              if (event) return Promise.resolve({ done: false as const, value: event })
              if (closed)
                return Promise.resolve({
                  done: true as const,
                  value: undefined,
                })
              return new Promise<IteratorResult<SessionMessageEvent>>((resolve) =>
                waiters.push(resolve),
              )
            },
            return: async () => {
              close()
              return { done: true as const, value: undefined }
            },
          }
        },
      },
      close,
    }
  }

  relationship(sessionId: string): EnsureSessionRequest {
    const entry = this.entries.get(sessionId)
    if (!entry) throw new RpcError('SessionNotFound', `Session ${sessionId} is not available`)
    return {
      session_id: entry.session_id,
      task_id: entry.task_id,
      agent_id: entry.agent_id,
    }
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
    return this.runInOperationLane(request.session_id, () => this.stopDirect(request))
  }

  private stopDirect(
    request: StopSessionRequest,
  ): Promise<{ status: 'stopped' | 'already_stopped' }> {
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
          return {
            session_id: sessionId,
            runtime_present: false,
            last_status: 'not_running',
          }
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
        return {
          session_id: sessionId,
          runtime_present: false,
          last_status: 'preparing',
        }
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
        {
          session_id: entry.session_id,
          task_id: entry.task_id,
          agent_id: entry.agent_id,
        },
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
    entry.terminal = {
      last_status: status,
      ended_at: this.now(),
      ended_reason: reason,
    }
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
