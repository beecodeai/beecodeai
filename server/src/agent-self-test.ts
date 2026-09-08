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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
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
function isClosedTerminal(event: unknown, sessionId: number): boolean {
  if (!event || typeof event !== 'object') return false
  const e = event as Record<string, unknown>,
    fact = e.data
  return (
    e.sessionId === sessionId &&
    Number.isSafeInteger(e.seq) &&
    Number(e.seq) > 0 &&
    e.type === 'session-terminal' &&
    typeof fact === 'object' &&
    fact !== null &&
    (fact as Record<string, unknown>).type === 'session-terminal' &&
    (fact as Record<string, unknown>).reason === 'closed'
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
    terminalClosed = false,
    comment = false
  const relayController = new AbortController()
  let relayDone = Promise.resolve(),
    relayError: unknown
  let relaySubscribed = false,
    relayEnded = false
  let cleanupAttempted = false
  try {
    await ctx.deps.daemonClient.ensure(
      computer.daemonEndpoint,
      computer.computerToken,
      { sessionId, taskId, agentId },
      ctx.requestId,
    )
    while (Date.now() < deadline) {
      const status = await ctx.deps.daemonClient.status(
        computer.daemonEndpoint,
        computer.computerToken,
        [sessionId],
        ctx.requestId,
      )
      const observed = status.sessions[0]
      if (observed?.sessionId === sessionId && observed.lastStatus !== 'preparing') break
      await sleep(100)
    }
    const prepared = await ctx.deps.daemonClient.status(
      computer.daemonEndpoint,
      computer.computerToken,
      [sessionId],
      ctx.requestId,
    )
    if (
      prepared.sessions[0]?.sessionId !== sessionId ||
      !['idle', 'turn_running'].includes(prepared.sessions[0].lastStatus)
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
      if (isClosedTerminal(value.event, sessionId)) terminalClosed = true
    })
      .then(() => undefined)
      .catch((error) => {
        relayError = error
      })
      .finally(() => {
        relayEnded = true
      })
    while (Date.now() < deadline && !relaySubscribed) {
      if (relayError || relayEnded)
        throw relayError ?? new RpcError('OutcomeUnknown', 'Agent self-test relay ended early')
      await sleep(10)
    }
    if (!relaySubscribed)
      throw new RpcError('OutcomeUnknown', 'Agent self-test relay subscription is unknown')
    await ctx.deps.daemonClient.eventsAvailable(
      computer.daemonEndpoint,
      computer.computerToken,
      sessionId,
      ctx.requestId,
    )
    while (Date.now() < deadline && !(comment && turnCompleted)) {
      if (relayError || relayEnded)
        throw relayError ?? new RpcError('OutcomeUnknown', 'Agent self-test relay ended early')
      comment = await hasNonceComment(db, taskId, agentId, nonce)
      if (!(comment && turnCompleted)) await sleep(100)
    }
    if (!(comment && turnCompleted))
      throw new RpcError(
        'OutcomeUnknown',
        comment
          ? 'Agent self-test turn completion is missing'
          : turnCompleted
            ? 'Agent self-test nonce comment is missing'
            : 'Agent self-test comment and turn completion are missing',
      )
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
    while (Date.now() < deadline && !terminalClosed) {
      if (relayError || relayEnded)
        throw relayError ?? new RpcError('OutcomeUnknown', 'Agent self-test relay ended early')
      await sleep(100)
    }
    if (!terminalClosed || stopCount !== 1)
      throw new RpcError('OutcomeUnknown', 'Agent self-test terminal outcome is unknown')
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
    relayController.abort()
    await relayDone?.catch(() => undefined)
    let cleanupConfirmed = false
    try {
      if (!cleanupAttempted) {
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
        cleanupConfirmed = true
      }
    } catch {
      // Preserve the hidden records: a dropped cleanup response is OutcomeUnknown.
    }
    if (cleanupConfirmed) await deleteHiddenRecords(db, taskId, sessionId)
    if (error instanceof RpcError) throw error
    if (error instanceof DaemonClientError)
      throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
    throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
  }
}
