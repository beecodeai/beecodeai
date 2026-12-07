import { and, eq, isNull } from 'drizzle-orm'
import { DaemonClientError } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, sessions, taskEvents, tasks } from './db/schema.js'
import { logCatch } from './log-catch.js'
import type { HandlerCtx } from './rpc.js'
import { RpcError } from './rpc.js'
import { ensureSystemTestRepo } from './system-test-repo.js'
import { recordTaskEvent } from './task-events.js'
import { openRelay } from './ws-relay.js'

const DEADLINE_MS = 120_000
/** The Agent only has to reply with this comment for a self-test to count as observed. */
const SELF_TEST_REPLY = '收到'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type TerminalObservation =
  | { kind: 'none' }
  | { kind: 'closed' }
  | { kind: 'dead'; code: string; message: string }

/** Classifies one relay/store event into the canonical Terminal observation for this Session. */
function parseTerminalObservation(event: unknown, sessionId: number): TerminalObservation {
  if (!event || typeof event !== 'object') return { kind: 'none' }
  const e = event as Record<string, unknown>
  // 终态只有一个 wire 形态：由 normalized 行派生的 SessionTerminated。
  if (e.type !== 'SessionTerminated') return { kind: 'none' }
  // Events for another Session or without a valid sequence never belong to this self-test.
  if (e.sessionId !== sessionId) return { kind: 'none' }
  if (!Number.isSafeInteger(e.seq) || Number(e.seq) <= 0) return { kind: 'none' }
  const data = e.data
  if (!data || typeof data !== 'object') return { kind: 'none' }
  const fact = data as Record<string, unknown>
  if (fact.reason === 'closed') return { kind: 'closed' }
  if (fact.reason !== 'dead') return { kind: 'none' }
  const error = fact.error
  const errorFact =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : undefined
  const code = errorFact?.code
  const message = errorFact?.message
  const hasCode = typeof code === 'string' && code.length > 0
  const hasMessage = typeof message === 'string' && message.length > 0
  return {
    kind: 'dead',
    code: hasCode ? (code as string) : 'RuntimeFailed',
    message: hasMessage ? (message as string) : hasCode ? (code as string) : '智能体运行失败',
  }
}

function runtimeFailureError(terminal: { code: string; message: string }) {
  return new RpcError('RuntimeUnavailable', `智能体自检失败：${terminal.message}`, {
    runtimeError: { code: terminal.code, message: terminal.message },
  })
}

function isTurnCompleted(event: unknown, sessionId: number): boolean {
  if (!event || typeof event !== 'object') return false
  const e = event as Record<string, unknown>,
    fact = e.data
  return (
    e.sessionId === sessionId &&
    Number.isSafeInteger(e.seq) &&
    Number(e.seq) > 0 &&
    e.type === 'TurnEnded' &&
    typeof fact === 'object' &&
    fact !== null &&
    (fact as Record<string, unknown>).type === 'TurnEnded' &&
    (fact as Record<string, unknown>).outcome === 'completed'
  )
}

async function hasSelfTestComment(db: ServerOrm, taskId: number, agentId: number) {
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
  const match = rows.find(
    (row) =>
      row.authorId === agentId &&
      row.authorType === 'agent' &&
      row.authorTaskId === taskId &&
      typeof row.content === 'string' &&
      row.content.includes(SELF_TEST_REPLY),
  )
  return typeof match?.content === 'string' ? match.content : undefined
}

/**
 * self-test 任务保留（system 团队对列表/搜索/详情隐藏），结束时置 closed，
 * 其 daemon root 交给定时清理按 TTL 回收；不再硬删隐藏记录。
 */
async function closeSelfTestTask(db: ServerOrm, taskId: number): Promise<void> {
  const at = Date.now()
  await db
    .update(tasks)
    .set({ status: 'closed', closedAt: at, updatedAt: at })
    .where(eq(tasks.id, taskId))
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
  if (!agent) throw new RpcError('ObjectNotFound', '智能体不存在')
  const [computer] = await db
    .select({ tokenHash: computers.tokenHash, ownerUserId: computers.ownerUserId })
    .from(computers)
    .where(and(eq(computers.id, agent.computerId), isNull(computers.deletedAt)))
    .limit(1)
  if (!computer?.tokenHash) throw new RpcError('ComputerOffline', '电脑离线')
  const computerId = agent.computerId
  const { repoId: systemRepoId, teamId: systemTeamId } = await ensureSystemTestRepo(db)
  const at = Date.now()
  const ids = await db.transaction(async (tx) => {
    const [task] = await tx
      .insert(tasks)
      .values({
        repoId: systemRepoId,
        teamId: systemTeamId,
        title: 'Managed Agent self-test',
        description: '',
        status: 'open',
        agentIds: [agentId],
        executorAgentId: agentId,
        // 内部自检任务不经过 task/create，也必须显式带时区；DB default 已删除。
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        createdAt: at,
        updatedAt: at,
        workflowStage: 'developing',
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('Self-test Task insert returned no row')
    await tx
      .update(tasks)
      .set({
        description: `这是 Agent 自检任务。请只执行一个动作：beecodeai comment create --task-id ${task.id} --content ${SELF_TEST_REPLY}，然后结束 turn。不要用普通文本输出代替评论。`,
      })
      .where(eq(tasks.id, task.id))
    const [session] = await tx
      .insert(sessions)
      .values({
        taskId: task.id,
        agentId,
        computerId: agent.computerId,
        // 事件归属：自检任务在 system 团队下，三列同样写一次即不变。
        teamId: systemTeamId,
        ownerUserId: Number(computer.ownerUserId),
        repoId: systemRepoId,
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
    turnCompleted = false
  let comment: string | undefined
  const relayController = new AbortController()
  let relayDone = Promise.resolve(),
    relayError: unknown
  let relaySubscribed = false,
    relayEnded = false
  const state: { terminal: TerminalObservation } = { terminal: { kind: 'none' } }
  let terminalSealed = false
  const hasValidTerminal = () => state.terminal.kind === 'closed' || state.terminal.kind === 'dead'
  const observeTerminal = (event: unknown) => {
    if (terminalSealed || state.terminal.kind === 'dead') return
    const next = parseTerminalObservation(event, sessionId)
    if (next.kind === 'none') return
    if (next.kind === 'dead') {
      state.terminal = next
      return
    }
    if (state.terminal.kind !== 'closed') state.terminal = next
  }
  const throwIfRuntimeFailure = () => {
    if (state.terminal.kind === 'dead') throw runtimeFailureError(state.terminal)
  }
  const missingEvidenceError = (commentSeen: boolean, turnSeen: boolean) =>
    new RpcError(
      'OutcomeUnknown',
      commentSeen
        ? '智能体自检缺少回合结束事件'
        : turnSeen
          ? '智能体自检缺少回复评论'
          : '智能体自检缺少回复评论和回合结束事件',
    )
  // A self-closing Runtime can complete the live stream before the close-path Terminal is
  // broadcast, so one bounded catch-up read of the canonical Message Store is allowed.
  let catchUpAttempted = false
  const readPersistedTerminal = async () => {
    if (catchUpAttempted) return
    catchUpAttempted = true
    const page = await ctx.deps.daemonClient.messages(computerId, sessionId, 0, ctx.requestId)
    for (const event of page.events) observeTerminal(event)
  }
  try {
    await ctx.deps.daemonClient.ensure(computerId, { sessionId, taskId, agentId }, ctx.requestId)
    let observedStatus: string | undefined
    while (Date.now() < deadline) {
      const status = await ctx.deps.daemonClient.status(computerId, [sessionId], ctx.requestId)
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
      throw new RpcError('OutcomeUnknown', '智能体自检的编程引擎准备结果未知')
    relayDone = relay(ctx.deps, sessionId, 0, ctx.requestId, relayController, async (frame) => {
      if (!frame || typeof frame !== 'object')
        throw new RpcError('OutcomeUnknown', '智能体自检的中继结果未知')
      const value = frame as Record<string, unknown>
      if (value.type === 'subscribe-response') {
        if (value.requestId !== ctx.requestId || value.ok !== true)
          throw new RpcError('OutcomeUnknown', '智能体自检的中继订阅状态未知')
        relaySubscribed = true
        return
      }
      if (value.type !== 'session-event' || !relaySubscribed)
        throw new RpcError('OutcomeUnknown', '智能体自检的中继结果未知')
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
      throwIfRuntimeFailure()
      throw new RpcError('OutcomeUnknown', '智能体自检的中继订阅状态未知')
    }
    // A catch-up Terminal is already authoritative; failed/ended Sessions cannot accept input.
    if (!hasValidTerminal() && observedStatus !== 'failed' && observedStatus !== 'ended') {
      try {
        await ctx.deps.daemonClient.eventsAvailable(computerId, sessionId, ctx.requestId)
      } catch {
        // The result is decided by the Terminal; once one is merged the ping failure is moot.
        terminalSealed = true
        if (!hasValidTerminal()) throw new RpcError('OutcomeUnknown', '智能体自检的中继结果未知')
      }
    }
    while (Date.now() < deadline) {
      throwIfRuntimeFailure()
      if (relayError) throw relayError
      comment = await hasSelfTestComment(db, taskId, agentId)
      // A frame merged while the evidence query was in flight is authoritative.
      throwIfRuntimeFailure()
      if (comment !== undefined && turnCompleted) break
      if (state.terminal.kind === 'closed') {
        // 终态可能在证据查询期间才落地：此时 comment 是查询开始时的旧值，关掉后再读一次，
        // 避免把已写入但没被上一次快照看到的评论判成缺失。
        comment = await hasSelfTestComment(db, taskId, agentId)
        if (!(comment !== undefined && turnCompleted))
          throw missingEvidenceError(comment !== undefined, turnCompleted)
        break
      }
      if (relayEnded) {
        if (!catchUpAttempted) {
          try {
            await readPersistedTerminal()
          } catch (error) {
            // 读不到持久化终态时，下面只能报 OutcomeUnknown，这里留下原因。
            logCatch('selfTest.terminalRead', error)
          }
          continue
        }
        throw new RpcError('OutcomeUnknown', '智能体自检中继提前结束')
      }
      await sleep(100)
    }
    throwIfRuntimeFailure()
    if (!(comment !== undefined && turnCompleted)) {
      comment = await hasSelfTestComment(db, taskId, agentId)
      if (!(comment !== undefined && turnCompleted))
        throw missingEvidenceError(comment !== undefined, turnCompleted)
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
    await ctx.deps.daemonClient.stop(computerId, { sessionId, reason: 'close' }, ctx.requestId)
    while (Date.now() < deadline) {
      throwIfRuntimeFailure()
      if (state.terminal.kind === 'closed') break
      if (relayError) throw relayError
      if (relayEnded) break
      await sleep(100)
    }
    if (state.terminal.kind !== 'closed') {
      try {
        await readPersistedTerminal()
      } catch (error) {
        // 读不到持久化终态时，终态只能报未知，这里留下原因。
        logCatch('selfTest.terminalRead', error)
      }
      throwIfRuntimeFailure()
    }
    if (state.terminal.kind !== 'closed' || stopCount !== 1)
      throw new RpcError('OutcomeUnknown', '智能体自检的终端结果未知')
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
    if (!statusAcked) throw new RpcError('OutcomeUnknown', '智能体自检的状态确认结果未知')
    relayController.abort()
    await relayDone.catch((error) => {
      if (!relayController.signal.aborted) throw error
    })
    const relayDrained = relayEnded
    if (!relayDrained) throw new RpcError('OutcomeUnknown', '智能体自检的中继排空结果未知')
    await closeSelfTestTask(db, taskId)
    return {
      ok: true,
      agentComment: comment,
      durationMs: Date.now() - started,
      taskId,
      sessionId,
      commentObserved: comment !== undefined,
      turnCompleted,
      terminalClosed,
      statusAcked,
      relayDrained,
    }
  } catch (error) {
    terminalSealed = true
    relayController.abort()
    // relayDone 创建处已 .catch 收进 relayError，永不 reject，这里只是等中继收尾。
    await relayDone?.catch(() => undefined)
    // 失败也置 closed，避免 self-test 任务永久 open 让其 daemon root 无法回收。
    await closeSelfTestTask(db, taskId).catch((error: unknown) =>
      logCatch('selfTest.closeTask', error),
    )
    if (error instanceof RpcError) throw error
    if (error instanceof DaemonClientError)
      throw new RpcError('OutcomeUnknown', '智能体自检结果未知')
    throw new RpcError('OutcomeUnknown', '智能体自检结果未知')
  }
}
