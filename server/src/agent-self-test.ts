import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { DaemonClientError } from './daemon-client.js'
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
function hasNonceComment(db: Database.Database, taskId: number, agentId: number, nonce: string) {
  const rows = db
    .prepare(
      "SELECT content,authorId,authorType,authorTaskId FROM taskEvents WHERE taskId=? AND type='comment' AND authorType='agent' AND authorId=?",
    )
    .all(taskId, agentId) as Record<string, unknown>[]
  return rows.some((row) => {
    if (row.authorId !== agentId || row.authorType !== 'agent' || row.authorTaskId !== taskId)
      return false
    try {
      return row.content === nonce
    } catch {
      return false
    }
  })
}

export async function runAgentSelfTest(
  ctx: HandlerCtx,
  agentId: number,
  timeoutMs = DEADLINE_MS,
  relay = openRelay,
) {
  const db = ctx.deps.db.sqlite
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(agentId) as
    | Record<string, unknown>
    | undefined
  if (!agent) throw new RpcError('ObjectNotFound', 'Agent not found')
  const computer = db
    .prepare('SELECT daemonEndpoint FROM computers WHERE id=? AND deletedAt IS NULL')
    .get(agent.computerId) as { daemonEndpoint: string | null } | undefined
  if (!computer?.daemonEndpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
  ensureSystemTestRepo(db)
  const nonce = randomUUID(),
    at = Date.now()
  const ids = db.transaction(() => {
    const systemRepo = db.prepare("SELECT id FROM repos WHERE repoType='systemTest'").get() as
      | { id: number }
      | undefined
    if (!systemRepo) throw new Error('System test Repo is missing')
    const taskId = Number(
      db
        .prepare(
          `INSERT INTO tasks(repoId,title,description,status,agentIds,executorAgentId,createdAt,updatedAt,workflowStage) VALUES(?,'Managed Agent self-test','','open',?,?,?,?,'developing')`,
        )
        .run(systemRepo.id, JSON.stringify([agentId]), agentId, at, at).lastInsertRowid,
    )
    db.prepare('UPDATE tasks SET description=? WHERE id=?').run(
      `Self-test: execute this command now as the only action, then end the turn: beecodeai comment create --task-id ${taskId} --content ${nonce}. The comment content must equal the nonce exactly; plain-text output is not a substitute.`,
      taskId,
    )
    const sessionId = Number(
      db
        .prepare(
          "INSERT INTO sessions(taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(?,?,?,'active',?,?)",
        )
        .run(taskId, agentId, agent.computerId, at, at).lastInsertRowid,
    )
    recordTaskEvent(db, {
      taskId,
      type: 'task_created',
      author: { type: 'system', id: null, taskId: null },
      at,
    })
    return { taskId, sessionId }
  })()
  const { taskId, sessionId } = ids
  const started = Date.now(),
    deadline = started + timeoutMs
  let stopCount = 0,
    turnCompleted = false,
    terminalClosed = false,
    comment = false
  const relayController = new AbortController()
  let relayDone: Promise<void> | undefined, relayError: unknown
  let relaySubscribed = false,
    relayEnded = false
  let cleanupAttempted = false
  try {
    await ctx.deps.daemonClient.ensure(
      computer.daemonEndpoint,
      { sessionId, taskId, agentId },
      ctx.requestId,
    )
    while (Date.now() < deadline) {
      const status = await ctx.deps.daemonClient.status(
        computer.daemonEndpoint,
        [sessionId],
        ctx.requestId,
      )
      const observed = status.sessions[0]
      if (observed?.sessionId === sessionId && observed.lastStatus !== 'preparing') break
      await sleep(100)
    }
    const prepared = await ctx.deps.daemonClient.status(
      computer.daemonEndpoint,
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
    await ctx.deps.daemonClient.eventsAvailable(computer.daemonEndpoint, sessionId, ctx.requestId)
    while (Date.now() < deadline && !(comment && turnCompleted)) {
      if (relayError || relayEnded)
        throw relayError ?? new RpcError('OutcomeUnknown', 'Agent self-test relay ended early')
      comment = hasNonceComment(db, taskId, agentId, nonce)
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
    db.prepare(
      "UPDATE sessions SET desiredState='ended',desiredReason='close',desiredEndedAt=?,updatedAt=? WHERE id=?",
    ).run(Date.now(), Date.now(), sessionId)
    stopCount++
    await ctx.deps.daemonClient.stop(
      computer.daemonEndpoint,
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
    while (
      Date.now() < deadline &&
      ctx.deps.statusProjector.acknowledgedStatus(sessionId) !== 'ended'
    )
      await sleep(100)
    const statusAcked = ctx.deps.statusProjector.acknowledgedStatus(sessionId) === 'ended'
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
      'task/cleanup',
      { taskId },
      z.object({ status: z.enum(['cleaned', 'already-cleaned']) }),
      ctx.requestId,
      undefined,
      timeoutMs,
    )
    db.transaction(() => {
      db.prepare('DELETE FROM taskEvents WHERE taskId=?').run(taskId)
      db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId)
      db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
    })()
    const daemonCleaned = true
    const hiddenRecords = db
      .prepare(
        `SELECT
          (SELECT count(*) FROM taskEvents WHERE taskId=?) +
          (SELECT count(*) FROM sessions WHERE id=?) +
          (SELECT count(*) FROM tasks WHERE id=?) AS count`,
      )
      .get(taskId, sessionId, taskId) as { count: number }
    const hiddenRecordsDeleted = hiddenRecords.count === 0
    if (!hiddenRecordsDeleted)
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
      hiddenRecordsDeleted,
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
    if (cleanupConfirmed)
      db.transaction(() => {
        db.prepare('DELETE FROM taskEvents WHERE taskId=?').run(taskId)
        db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId)
        db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
      })()
    if (error instanceof RpcError) throw error
    if (error instanceof DaemonClientError)
      throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
    throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
  }
}
