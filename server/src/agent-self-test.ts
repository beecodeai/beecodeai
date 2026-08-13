import { randomUUID } from 'node:crypto'
import { DaemonClientError } from './daemon-client.js'
import type { HandlerCtx } from './rpc.js'
import { RpcError } from './rpc.js'

export const SYSTEM_TEST_REPO_ID = '__beecodeai_system_test__'
const DEADLINE_MS = 120_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function isTurnCompleted(event: unknown, sessionId: string): boolean {
  if (!event || typeof event !== 'object') return false
  const e = event as Record<string, unknown>,
    fact = e.fact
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
function isClosedTerminal(event: unknown, sessionId: string): boolean {
  if (!event || typeof event !== 'object') return false
  const e = event as Record<string, unknown>,
    fact = e.fact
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
function hasNonceComment(db: any, taskId: string, agentId: string, nonce: string) {
  const rows = db
    .prepare(
      "SELECT payload,authorId,authorType,authorTaskId FROM taskEvents WHERE taskId=? AND type='comment' AND authorType='agent' AND authorId=?",
    )
    .all(taskId, agentId) as Record<string, unknown>[]
  return rows.some((row) => {
    if (row.authorId !== agentId || row.authorType !== 'agent' || row.authorTaskId !== null)
      return false
    try {
      return (JSON.parse(String(row.payload)) as Record<string, unknown>).content === nonce
    } catch {
      return false
    }
  })
}

export async function runAgentSelfTest(ctx: HandlerCtx, agentId: string, timeoutMs = DEADLINE_MS) {
  const db = ctx.deps.db.sqlite
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(agentId) as
    | Record<string, unknown>
    | undefined
  if (!agent) throw new RpcError('ObjectNotFound', 'Agent not found')
  const active = db.prepare('SELECT 1 FROM agentSelfTestLocks WHERE agentId=?').get(agentId)
  if (active) throw new RpcError('InvalidParams', 'Agent self-test is already running')
  const computer = db
    .prepare('SELECT daemonEndpoint FROM computers WHERE id=? AND deletedAt IS NULL')
    .get(agent.computerId) as { daemonEndpoint: string | null } | undefined
  if (!computer?.daemonEndpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
  const nonce = randomUUID(),
    taskId = `selftest-task-${randomUUID()}`,
    sessionId = `selftest-session-${randomUUID()}`,
    at = Date.now()
  try {
    db.prepare('INSERT INTO agentSelfTestLocks(agentId,taskId,createdAt) VALUES(?,?,?)').run(
      agentId,
      taskId,
      at,
    )
  } catch {
    throw new RpcError('InvalidParams', 'Agent self-test is already running')
  }
  db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO repos(id,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(?, 'systemTest',NULL,NULL,NULL,NULL,'System self-test',NULL,0,NULL,NULL,'[]',?,?)`,
    ).run(SYSTEM_TEST_REPO_ID, at, at)
    db.prepare(
      `INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,executorAgentId,createdAt,updatedAt,workflowStage) VALUES(?,(SELECT COALESCE(MAX(num),0)+1 FROM tasks WHERE repoId=?),?,'Managed Agent self-test',?,'open',?,?,?,?,'developing')`,
    ).run(
      taskId,
      SYSTEM_TEST_REPO_ID,
      SYSTEM_TEST_REPO_ID,
      `请通过 beecodeai comment create 向当前任务回复 nonce：${nonce}`,
      JSON.stringify([agentId]),
      agentId,
      at,
      at,
    )
    db.prepare(
      "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(?,?,?,?,'active',?,?)",
    ).run(sessionId, taskId, agentId, agent.computerId, at, at)
    db.prepare(
      "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?, 'task_created',NULL,'system',NULL,?,?)",
    ).run(
      taskId,
      at,
      JSON.stringify({ title: 'Managed Agent self-test', repoId: SYSTEM_TEST_REPO_ID }),
    )
  })()
  const started = Date.now(),
    deadline = started + timeoutMs
  let stopCount = 0,
    cursor = 0,
    turnCompleted = false,
    terminalClosed = false,
    comment = false
  try {
    await ctx.deps.daemonClient.ensure(
      computer.daemonEndpoint,
      { sessionId, taskId, agentId },
      ctx.requestId,
    )
    await ctx.deps.daemonClient.eventsAvailable(computer.daemonEndpoint, sessionId, ctx.requestId)
    while (Date.now() < deadline && !(comment && turnCompleted)) {
      comment = hasNonceComment(db, taskId, agentId, nonce)
      const page = await ctx.deps.daemonClient.messages(
        computer.daemonEndpoint,
        sessionId,
        cursor,
        ctx.requestId,
      )
      for (const event of page.events) if (isTurnCompleted(event, sessionId)) turnCompleted = true
      if (
        !Number.isSafeInteger(page.nextCursor) ||
        page.nextCursor < cursor ||
        page.nextCursor > cursor + page.events.length
      )
        throw new RpcError('OutcomeUnknown', 'Agent self-test message cursor is invalid')
      cursor = page.nextCursor
      if (!(comment && turnCompleted)) await sleep(100)
    }
    if (!(comment && turnCompleted))
      throw new RpcError('OutcomeUnknown', 'Agent self-test completion outcome is unknown')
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
      const page = await ctx.deps.daemonClient.messages(
        computer.daemonEndpoint,
        sessionId,
        cursor,
        ctx.requestId,
      )
      for (const event of page.events) if (isClosedTerminal(event, sessionId)) terminalClosed = true
      if (
        !Number.isSafeInteger(page.nextCursor) ||
        page.nextCursor < cursor ||
        page.nextCursor > cursor + page.events.length
      )
        throw new RpcError('OutcomeUnknown', 'Agent self-test message cursor is invalid')
      cursor = page.nextCursor
      if (!terminalClosed) await sleep(100)
    }
    if (!terminalClosed || stopCount !== 1)
      throw new RpcError('OutcomeUnknown', 'Agent self-test terminal outcome is unknown')
    const observedStatus = await ctx.deps.statusProjector.refresh(sessionId)
    if (observedStatus !== 'ended')
      throw new RpcError('OutcomeUnknown', 'Agent self-test status ACK outcome is unknown')
    await ctx.deps.daemonClient.cleanup(computer.daemonEndpoint, sessionId, ctx.requestId)
    db.transaction(() => {
      db.prepare('DELETE FROM taskEvents WHERE taskId=?').run(taskId)
      db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId)
      db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
      db.prepare('DELETE FROM agentSelfTestLocks WHERE agentId=? AND taskId=?').run(agentId, taskId)
    })()
    return { ok: true, agentComment: nonce, durationMs: Date.now() - started, taskId, sessionId }
  } catch (error) {
    try {
      await ctx.deps.daemonClient.cleanup(computer.daemonEndpoint, sessionId, ctx.requestId)
    } catch {
      /* remain unknown */
    }
    db.transaction(() => {
      db.prepare('DELETE FROM taskEvents WHERE taskId=?').run(taskId)
      db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId)
      db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
      db.prepare('DELETE FROM agentSelfTestLocks WHERE agentId=? AND taskId=?').run(agentId, taskId)
    })()
    if (error instanceof RpcError) throw error
    if (error instanceof DaemonClientError)
      throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
    throw new RpcError('OutcomeUnknown', 'Agent self-test outcome is unknown')
  }
}
