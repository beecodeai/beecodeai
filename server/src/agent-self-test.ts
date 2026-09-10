import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { DaemonClientError } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, sessions, taskEvents, tasks } from './db/schema.js'
import type { HandlerCtx } from './rpc.js'
import { RpcError } from './rpc.js'
import { ensureSystemTestRepo } from './system-test-repo.js'
import { recordTaskEvent } from './task-events.js'
import { openRelay } from './ws-relay.js'

const DEADLINE_MS = 120_000
const MAX_TERMINAL_CODE_LENGTH = 64
const MAX_TERMINAL_MESSAGE_LENGTH = 300
const TERMINAL_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type TerminalObservation =
  | { kind: 'none' }
  | { kind: 'closed' }
  | { kind: 'dead'; code: string; message: string }
  | { kind: 'invalid' }

function isBoundedTerminalCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TERMINAL_CODE_LENGTH &&
    TERMINAL_CODE_PATTERN.test(value)
  )
}

function isBoundedTerminalMessage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_TERMINAL_MESSAGE_LENGTH
  )
}

/** Classifies one relay event into the canonical Terminal observation for this Session. */
function parseTerminalObservation(event: unknown, sessionId: number): TerminalObservation {
  if (!event || typeof event !== 'object') return { kind: 'invalid' }
  const e = event as Record<string, unknown>
  const controlFact = e.type === 'session-terminal'
  const realtime = e.type === 'SessionTerminated'
  if (!controlFact && !realtime) return { kind: 'none' }
  if (e.sessionId !== sessionId) return { kind: 'invalid' }
  if (!Number.isSafeInteger(e.seq) || Number(e.seq) <= 0) return { kind: 'invalid' }
  const data = e.data
  if (!data || typeof data !== 'object') return { kind: 'invalid' }
  const fact = data as Record<string, unknown>
  if (controlFact && fact.type !== 'session-terminal') return { kind: 'invalid' }
  if (fact.reason === 'closed') return { kind: 'closed' }
  if (fact.reason !== 'dead') return { kind: 'invalid' }
  let code: unknown, message: unknown
  if (controlFact) {
    code = fact.code
    message = fact.message
  } else {
    const error = fact.error
    if (!error || typeof error !== 'object') return { kind: 'invalid' }
    code = (error as Record<string, unknown>).code
    message = (error as Record<string, unknown>).message
  }
  if (!isBoundedTerminalCode(code) || !isBoundedTerminalMessage(message)) return { kind: 'invalid' }
  return { kind: 'dead', code, message }
}

function runtimeFailureError(terminal: { code: string; message: string }) {
  return new RpcError('RuntimeUnavailable', `Agent self-test failed: ${terminal.message}`, {
    runtimeError: { code: terminal.code, message: terminal.message },
  })
}

/** A daemon RPC `SessionNotFound` surfaced by `DaemonClientError.data.code`. */
function isConcurrentSessionNotFound(error: unknown): boolean {
  return (
    error instanceof DaemonClientError &&
    typeof error.data === 'object' &&
    error.data !== null &&
    (error.data as { code?: unknown }).code === 'SessionNotFound'
  )
}

function isTurnCompleted(event: unknown, sessionId: number): boolean {
  if (!event || typeof event !== 'object') return false
  const e = event as Record<string, unknown>,
    fact = e.data
  return (
    e.sessionId === sessionId &&
    Number.isSafeInteger(e.seq) &&
    Number(e.seq) > 0 &&
    e.type === 'turn-ended' &&
    typeof fact === 'object' &&
    fact !== null &&
    (fact as Record<string, unknown>).type === 'turn-ended' &&
    (fact as Record<string, unknown>).outcome === 'completed'
  )
}

async function hasNonceComment(db: ServerOrm, taskId: number, agentId: number, nonce: string) {
  const rows = await db
    .select({
      content: taskEvents.content,
      authorId: taskEvents.authorId,
      authorType: taskEvents.authorType,
      authorTaskId: taskEvents.authorTaskId,
    })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.type, 'comment'),
        eq(taskEvents.authorType, 'agent'),
        eq(taskEvents.authorId, agentId),
      ),
    )
  return rows.some(
    (row) =>
      row.authorId === agentId &&
      row.authorType === 'agent' &&
      row.authorTaskId === taskId &&
      row.content === nonce,
  )
}

async function deleteHiddenRecords(db: ServerOrm, taskId: number, sessionId: number) {
  await db.transaction(async (tx) => {
    await tx.delete(taskEvents).where(eq(taskEvents.taskId, taskId))
    await tx.delete(sessions).where(eq(sessions.id, sessionId))
    await tx.delete(tasks).where(eq(tasks.id, taskId))
  })
}

async function hiddenRecordsDeleted(db: ServerOrm, taskId: number, sessionId: number) {
  const [events, session, task] = await Promise.all([
    db.select({ id: taskEvents.id }).from(taskEvents).where(eq(taskEvents.taskId, taskId)).limit(1),
    db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).limit(1),
    db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).limit(1),
  ])
  return events.length === 0 && session.length === 0 && task.length === 0
}

export async function runAgentSelfTest(
  ctx: HandlerCtx,
  agentId: number,
  timeoutMs = DEADLINE_MS,
  relay = openRelay,
) {
  const db = ctx.deps.db.orm
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .limit(1)
  if (!agent) throw new RpcError('ObjectNotFound', 'Agent not found')
  const [computer] = await db
    .select({
      daemonEndpoint: computers.daemonEndpoint,
      computerToken: computers.computerToken,
    })
    .from(computers)
    .where(and(eq(computers.id, agent.computerId), isNull(computers.deletedAt)))
    .limit(1)
  if (!computer?.daemonEndpoint || !computer.computerToken)
    throw new RpcError('ComputerOffline', 'Computer is offline')
  const daemonEndpoint = computer.daemonEndpoint
  const computerToken = computer.computerToken
  const systemRepoId = await ensureSystemTestRepo(db)
  const nonce = randomUUID(),
    at = Date.now()
  const ids = await db.transaction(async (tx) => {
    const [task] = await tx
      .insert(tasks)
      .values({
        repoId: systemRepoId,
        title: 'Managed Agent self-test',
        description: '',
        status: 'open',
        agentIds: [agentId],
        executorAgentId: agentId,
        createdAt: at,
        updatedAt: at,
        workflowStage: 'developing',
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('Self-test Task insert returned no row')
    await tx
      .update(tasks)
      .set({
        description: `Self-test: execute this command now as the only action, then end the turn: beecodeai comment create --task-id ${task.id} --content ${nonce}. The comment content must equal the nonce exactly; plain-text output is not a substitute.`,
      })
      .where(eq(tasks.id, task.id))
    const [session] = await tx
      .insert(sessions)
      .values({
        taskId: task.id,
        agentId,
        computerId: agent.computerId,
        desiredState: 'active',
        createdAt: at,
        updatedAt: at,
      })
      .returning({ id: sessions.id })
    if (!session) throw new Error('Self-test Session insert returned no row')
    await recordTaskEvent(tx, {
      taskId: task.id,
      type: 'task_created',
      author: { type: 'system', id: null, taskId: null },
      at,
    })
    return { taskId: task.id, sessionId: session.id }
  })
  const { taskId, sessionId } = ids
  const started = Date.now(),
    deadline = started + timeoutMs
  let stopCount = 0,
    turnCompleted = false,
    comment = false
  const relayController = new AbortController()
  let relayDone = Promise.resolve(),
    relayError: unknown
  let relaySubscribed = false,
    relayEnded = false
  let cleanupAttempted = false
  const state: { terminal: TerminalObservation } = { terminal: { kind: 'none' } }
  let terminalSealed = false
  const hasValidTerminal = () => state.terminal.kind === 'closed' || state.terminal.kind === 'dead'
  const observeTerminal = (event: unknown) => {
    if (terminalSealed) return
    const next = parseTerminalObservation(event, sessionId)
    if (next.kind === 'none') return
    // An invalid Terminal is an irreversible protocol failure: a later valid frame must not
    // repair it. A malformed duplicate after a valid Terminal is ignored.
    if (state.terminal.kind === 'invalid') return
    if (state.terminal.kind === 'dead') return
    if (next.kind === 'invalid') {
      state.terminal = next
      return
    }
    if (next.kind === 'dead') {
      state.terminal = next
      return
    }
    if (state.terminal.kind !== 'closed') state.terminal = next
  }
  const throwIfTerminalFatal = () => {
    if (state.terminal.kind === 'dead') throw runtimeFailureError(state.terminal)
    if (state.terminal.kind === 'invalid')
      throw new RpcError('OutcomeUnknown', 'Agent self-test terminal outcome is unknown')
  }
  const missingEvidenceError = (commentSeen: boolean, turnSeen: boolean) =>
    new RpcError(
      'OutcomeUnknown',
      commentSeen
        ? 'Agent self-test turn completion is missing'
        : turnSeen
          ? 'Agent self-test nonce comment is missing'
          : 'Agent self-test comment and turn completion are missing',
    )
  // A self-closing Runtime can complete the live stream before the close-path Terminal is
  // broadcast, so one bounded catch-up read of the canonical Message Store is allowed.
  let catchUpAttempted = false
  const readPersistedTerminal = async () => {
    if (catchUpAttempted) return
    catchUpAttempted = true
    const page = await ctx.deps.daemonClient.messages(
      daemonEndpoint,
      computerToken,
      sessionId,
      0,
      ctx.requestId,
    )
    for (const event of page.events) observeTerminal(event)
  }
  try {
    await ctx.deps.daemonClient.ensure(
      computer.daemonEndpoint,
      computer.computerToken,
      { sessionId, taskId, agentId },
      ctx.requestId,
    )
    let observedStatus: string | undefined
    while (Date.now() < deadline) {
      const status = await ctx.deps.daemonClient.status(
        computer.daemonEndpoint,
        computer.computerToken,
        [sessionId],
        ctx.requestId,
      )
      const observed = status.sessions[0]
      observedStatus = observed?.sessionId === sessionId ? observed.lastStatus : undefined
      if (observedStatus !== undefined && observedStatus !== 'preparing') break
      await sleep(100)
    }
    if (
      observedStatus === undefined ||
      observedStatus === 'preparing' ||
      observedStatus === 'not_running'
    )
      throw new RpcError('OutcomeUnknown', 'Agent self-test Runtime preparation outcome is unknown')
    relayDone = relay(ctx.deps, sessionId, 0, ctx.requestId, relayController, async (frame) => {
      if (!frame || typeof frame !== 'object')
        throw new RpcError('OutcomeUnknown', 'Agent self-test relay outcome is unknown')
      const value = frame as Record<string, unknown>
      if (value.type === 'subscribe-response') {
        if (value.requestId !== ctx.requestId || value.ok !== true)
          throw new RpcError('OutcomeUnknown', 'Agent self-test relay subscription is unknown')
        relaySubscribed = true
        return
      }
      if (value.type !== 'session-event' || !relaySubscribed)
        throw new RpcError('OutcomeUnknown', 'Agent self-test relay outcome is unknown')
      if (isTurnCompleted(value.event, sessionId)) turnCompleted = true
      observeTerminal(value.event)
    })
      .then(() => undefined)
      .catch((error) => {
        relayError = error
      })
      .finally(() => {
        relayEnded = true
      })
    while (Date.now() < deadline && !relaySubscribed) {
      if (relayError) throw relayError
      if (relayEnded) break
      await sleep(10)
    }
    if (!relaySubscribed) {
      throwIfTerminalFatal()
      throw new RpcError('OutcomeUnknown', 'Agent self-test relay subscription is unknown')
    }
    // A catch-up Terminal is already authoritative; failed/ended Sessions cannot accept input.
    if (!hasValidTerminal() && observedStatus !== 'failed' && observedStatus !== 'ended') {
      try {
        await ctx.deps.daemonClient.eventsAvailable(
          daemonEndpoint,
          computerToken,
          sessionId,
          ctx.requestId,
        )
      } catch (error) {
        // Only a concurrent `SessionNotFound` may be excused, and only by a Terminal that was
        // merged before the error; every other daemon failure stays fail-closed.
        terminalSealed = true
        if (!isConcurrentSessionNotFound(error) || !hasValidTerminal()) {
          throwIfTerminalFatal()
          throw error
        }
      }
    }
    while (Date.now() < deadline) {
      throwIfTerminalFatal()
      if (relayError) throw relayError
      comment = await hasNonceComment(db, taskId, agentId, nonce)
      // A frame merged while the evidence query was in flight is authoritative.
      throwIfTerminalFatal()
      if (comment && turnCompleted) break
      if (state.terminal.kind === 'closed') throw missingEvidenceError(comment, turnCompleted)
      if (relayEnded) {
        if (!catchUpAttempted) {
          try {
            await readPersistedTerminal()
          } catch {
            // Fall through: the live relay classification stays authoritative.
          }
          continue
        }
        throw new RpcError('OutcomeUnknown', 'Agent self-test relay ended early')
      }
      await sleep(100)
    }
    throwIfTerminalFatal()
    if (!(comment && turnCompleted)) {
      comment = await hasNonceComment(db, taskId, agentId, nonce)
      if (!(comment && turnCompleted)) throw missingEvidenceError(comment, turnCompleted)
    }
    const endedAt = Date.now()
    await db
      .update(sessions)
      .set({
        desiredState: 'ended',
        desiredReason: 'close',
        desiredEndedAt: endedAt,
        updatedAt: endedAt,
      })
      .where(eq(sessions.id, sessionId))
    stopCount++
    await ctx.deps.daemonClient.stop(
      computer.daemonEndpoint,
      computer.computerToken,
      { sessionId, reason: 'close' },
      ctx.requestId,
    )
    while (Date.now() < deadline) {
      throwIfTerminalFatal()
      if (state.terminal.kind === 'closed') break
      if (relayError) throw relayError
      if (relayEnded) break
      await sleep(100)
    }
    if (state.terminal.kind !== 'closed') {
      try {
        await readPersistedTerminal()
      } catch {
        // Fall through: the terminal remains unknown.
      }
      throwIfTerminalFatal()
    }
    if (state.terminal.kind !== 'closed' || stopCount !== 1)
      throw new RpcError('OutcomeUnknown', 'Agent self-test terminal outcome is unknown')
    const terminalClosed = true
    let statusAcked = false
    while (Date.now() < deadline && !statusAcked) {
      const [projection] = await db
        .select({ lastStatus: sessions.lastStatus })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
      statusAcked = projection?.lastStatus === 'ended'
      if (!statusAcked) await sleep(100)
    }
    if (!statusAcked)
      throw new RpcError('OutcomeUnknown', 'Agent self-test status ACK outcome is unknown')
    relayController.abort()
    await relayDone.catch((error) => {
      if (!relayController.signal.aborted) throw error
    })
    const relayDrained = relayEnded
    if (!relayDrained)
      throw new RpcError('OutcomeUnknown', 'Agent self-test relay drain outcome is unknown')
    cleanupAttempted = true
    await ctx.deps.daemonClient.transient(
      computer.daemonEndpoint,
      computer.computerToken,
      'task/cleanup',
      { taskId },
      z.object({ status: z.enum(['cleaned', 'already-cleaned']) }),
      ctx.requestId,
      undefined,
      timeoutMs,
    )
    await deleteHiddenRecords(db, taskId, sessionId)
    const daemonCleaned = true
    const hiddenRecordsDeletedResult = await hiddenRecordsDeleted(db, taskId, sessionId)
    if (!hiddenRecordsDeletedResult)
      throw new RpcError('OutcomeUnknown', 'Agent self-test hidden record cleanup is unknown')
    return {
      ok: true,
      agentComment: nonce,
      durationMs: Date.now() - started,
      taskId,
      sessionId,
      commentObserved: comment,
      turnCompleted,
      terminalClosed,
      statusAcked,
      relayDrained,
      daemonCleaned,
      hiddenRecordsDeleted: hiddenRecordsDeletedResult,
    }
  } catch (error) {
    terminalSealed = true
    relayController.abort()
    await relayDone?.catch(() => undefined)
    let cleanupConfirmed = false
    if (!cleanupAttempted) {
      cleanupAttempted = true
      try {
        await ctx.deps.daemonClient.transient(
          computer.daemonEndpoint,
          computer.computerToken,
          'task/cleanup',
          { taskId },
          z.object({ status: z.enum(['cleaned', 'already-cleaned']) }),
          ctx.requestId,
          undefined,
          timeoutMs,
        )
        cleanupConfirmed = true
      } catch {
        // Preserve the hidden records: a dropped cleanup response is OutcomeUnknown.
      }
    }
    let hiddenRecordsRemoved = false
    if (cleanupConfirmed) {
      try {
        await deleteHiddenRecords(db, taskId, sessionId)
        hiddenRecordsRemoved = await hiddenRecordsDeleted(db, taskId, sessionId)
      } catch {
        // A failed hard-delete or verification keeps the outcome unknown.
      }
    }
    const runtimeFailure =
      error instanceof RpcError && error.code === 'RuntimeUnavailable' ? error : undefined
    // Cleanup uncertainty outranks an already-observed Runtime failure.
    if (runtimeFailure && cleanupConfirmed && hiddenRecordsRemoved) throw runtimeFailure
    if (runtimeFailure)
      throw new RpcError('OutcomeUnknown', 'Agent self-test cleanup outcome is unknown')
    if (error instanceof RpcError) throw error
    if (error instanceof DaemonClientError)
      throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
    throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
  }
}
