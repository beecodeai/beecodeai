import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, objectNotFound, parse, type Register, taskRow } from './business-shared.js'
import {
  type CommittedChangeSet,
  recordSessionChange,
  recordTaskChange,
} from './committed-changes.js'
import { DaemonClientError } from './daemon-client.js'
import { agents, computers, repos, sessions, taskEvents, tasks } from './db/schema.js'
import { isPrivilegedExecutor, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { enqueueSearchRefreshes } from './search/search-outbox.js'
import { planAgentChanges } from './task-agent-changes.js'
import { type Author, lockTaskRows, recordTaskEvent, type TaskTransaction } from './task-events.js'

const cleanupResponse = z.object({ status: z.enum(['cleaned', 'already-cleaned']) }).strict()

type ComputerTarget = {
  computerId: number
  daemonEndpoint: string | null
  computerToken: string | null
  computerDeletedAt: number | null
}
type SessionTarget = ComputerTarget & { id: number; shouldStop: boolean }
type ResetTargets = { sessions: SessionTarget[]; computers: ComputerTarget[] }

function hasCurrentMembership(task: typeof tasks.$inferSelect): boolean {
  return (
    task.agentIds.length > 0 ||
    task.pausedAgentIds.length > 0 ||
    task.executorAgentId !== null ||
    task.reviewerAgentId !== null
  )
}

async function requiresReset(
  db: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  task: typeof tasks.$inferSelect,
) {
  if (hasCurrentMembership(task)) return true
  return (
    (
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.taskId, task.id))
        .limit(1)
    ).length > 0
  )
}

function daemonError(error: unknown, computerId: number): never {
  if (!(error instanceof DaemonClientError)) throw error
  if (error.code === 'ComputerOffline')
    throw new RpcError('ComputerOffline', error.message, { computerId })
  if (error.code === 'DaemonTimeout')
    throw new RpcError('DaemonTimeout', error.message, { computerId })
  if (error.code === 'InvalidDaemonResponse')
    throw new RpcError('InvalidDaemonResponse', error.message, error.data)
  const data = error.data as { code?: string; data?: unknown } | undefined
  if (data?.code === 'ObjectInUse') throw new RpcError('ObjectInUse', error.message, data.data)
  throw new RpcError('InvalidDaemonResponse', 'Daemon returned an unknown error', error.data)
}

async function resetTaskExecution(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  author: Author,
): Promise<ResetTargets> {
  const [task] = await lockTaskRows(tx, [taskId])
  if (!task) objectNotFound('task', taskId)
  const memberIds = [...new Set([...task.agentIds, ...task.pausedAgentIds])]
  if (memberIds.length > 0) {
    const planned = planAgentChanges(
      {
        agentIds: task.agentIds,
        pausedAgentIds: task.pausedAgentIds,
        executorAgentId: task.executorAgentId,
        reviewerAgentId: task.reviewerAgentId,
      },
      memberIds.map((agentId) => ({ action: 'remove_agent' as const, agentId })),
    )
    if (planned.changes.length > 0)
      await recordTaskEvent(
        tx,
        {
          taskId,
          type: 'agents_updated',
          author,
          changes: planned.changes,
          task: planned.task,
        },
        changes,
      )
  }
  const sessionRows = await tx
    .select({
      id: sessions.id,
      computerId: sessions.computerId,
      daemonEndpoint: computers.daemonEndpoint,
      computerToken: computers.computerToken,
      computerDeletedAt: computers.deletedAt,
      desiredState: sessions.desiredState,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.taskId, taskId))
    .orderBy(sessions.id)
  const resetSessions: SessionTarget[] = sessionRows.map((session) => ({
    id: session.id,
    computerId: session.computerId,
    daemonEndpoint: session.daemonEndpoint,
    computerToken: session.computerToken,
    computerDeletedAt: session.computerDeletedAt,
    shouldStop: session.desiredState === 'active',
  }))
  const computerTargets = new Map<number, ComputerTarget>()
  for (const session of resetSessions) computerTargets.set(session.computerId, session)
  if (memberIds.length > 0) {
    const agentComputers = await tx
      .select({
        computerId: computers.id,
        daemonEndpoint: computers.daemonEndpoint,
        computerToken: computers.computerToken,
        computerDeletedAt: computers.deletedAt,
      })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .where(and(inArray(agents.id, memberIds), isNull(agents.deletedAt)))
    for (const computer of agentComputers) computerTargets.set(computer.computerId, computer)
  }
  const at = Date.now()
  const [updatedTask] = await tx
    .update(tasks)
    .set({
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
      privilegedMode: false,
      autoFollowUpEnabled: false,
      autoFollowUpLastActivityAt: null,
      updatedAt: at,
    })
    .where(eq(tasks.id, taskId))
    .returning()
  if (!updatedTask) objectNotFound('task', taskId)
  recordTaskChange(changes, 'updated', updatedTask)
  const abandonedSessions = await tx
    .update(sessions)
    .set({
      desiredState: 'ended',
      desiredReason: 'abandon',
      desiredEndedAt: sql`COALESCE(${sessions.desiredEndedAt}, ${at})`,
      updatedAt: at,
    })
    .where(eq(sessions.taskId, taskId))
    .returning()
  for (const session of abandonedSessions) recordSessionChange(changes, 'updated', session)
  return { sessions: resetSessions, computers: [...computerTargets.values()] }
}

const changeRepo: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z
      .object({
        id: z.number().int().positive(),
        repoId: IdSchema,
        confirmReset: z.boolean().optional(),
      })
      .strict(),
    raw,
  )
  const [current] = await ctx.deps.db.orm
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.id))
    .limit(1)
  if (!current) objectNotFound('task', input.id)
  const [target] = await ctx.deps.db.orm
    .select()
    .from(repos)
    .where(eq(repos.id, input.repoId))
    .limit(1)
  if (!target || target.repoType === 'systemTest' || target.deletedAt !== null)
    objectNotFound('repo', input.repoId)
  const author = await resolveRequestAuthor(ctx)
  if (author.type === 'agent' && !(await isPrivilegedExecutor(ctx.deps.db.orm, author)))
    throw new RpcError('PermissionDenied', 'Changing Task Repo requires privileged executor')
  if (current.repoId === input.repoId) return { task: taskRow(current), resetRequired: false }
  if ((await requiresReset(ctx.deps.db.orm, current)) && input.confirmReset !== true)
    return { task: taskRow(current), resetRequired: true }

  const originalRepoId = current.repoId
  const resetTargets =
    input.confirmReset === true
      ? await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, (tx, changes) =>
          resetTaskExecution(tx, changes, input.id, author),
        )
      : { sessions: [], computers: [] }
  for (const session of resetTargets.sessions) {
    if (!session.shouldStop) continue
    if (session.computerDeletedAt !== null || !session.daemonEndpoint || !session.computerToken)
      throw new RpcError('ComputerOffline', 'Computer is offline', {
        computerId: session.computerId,
      })
    try {
      await ctx.deps.daemonClient.stop(
        session.daemonEndpoint,
        session.computerToken,
        { sessionId: session.id, reason: 'abandon' },
        randomUUID(),
      )
    } catch (error) {
      daemonError(error, session.computerId)
    }
  }
  for (const computer of resetTargets.computers) {
    if (computer.computerDeletedAt !== null || !computer.daemonEndpoint || !computer.computerToken)
      throw new RpcError('ComputerOffline', 'Computer is offline', {
        computerId: computer.computerId,
      })
    try {
      await ctx.deps.daemonClient.transient(
        computer.daemonEndpoint,
        computer.computerToken,
        'task/cleanup',
        { taskId: input.id },
        cleanupResponse,
        randomUUID(),
      )
    } catch (error) {
      daemonError(error, computer.computerId)
    }
  }

  const updated = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      const [targetRepo] = await tx
        .select({ id: repos.id, repoType: repos.repoType, deletedAt: repos.deletedAt })
        .from(repos)
        .where(eq(repos.id, input.repoId))
        .limit(1)
        .for('update')
      if (!targetRepo || targetRepo.repoType === 'systemTest' || targetRepo.deletedAt !== null)
        objectNotFound('repo', input.repoId)
      const [task] = await lockTaskRows(tx, [input.id])
      if (!task) objectNotFound('task', input.id)
      const currentSessions = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.taskId, input.id))
        .orderBy(sessions.id)
      const currentSessionIds = currentSessions.map((session) => session.id)
      const capturedSessionIds = resetTargets.sessions.map((session) => session.id)
      if (
        task.repoId !== originalRepoId ||
        hasCurrentMembership(task) ||
        currentSessionIds.length !== capturedSessionIds.length ||
        currentSessionIds.some((id, index) => id !== capturedSessionIds[index])
      )
        throw new RpcError('ObjectInUse', 'Task execution state changed during Repo reset')
      const [changed] = await tx
        .update(tasks)
        .set({
          repoId: input.repoId,
          privilegedMode: false,
          autoFollowUpEnabled: false,
          autoFollowUpLastActivityAt: null,
          updatedAt: Date.now(),
        })
        .where(eq(tasks.id, input.id))
        .returning()
      if (!changed) objectNotFound('task', input.id)
      const eligibleEvents = await tx
        .select({ id: taskEvents.id, content: taskEvents.content })
        .from(taskEvents)
        .where(eq(taskEvents.taskId, input.id))
        .orderBy(taskEvents.id)
        .limit(1_000)
      await enqueueSearchRefreshes(
        tx,
        [
          { kind: 'task', sourceId: input.id },
          ...eligibleEvents
            .filter((event) => event.content?.trim())
            .map((event) => ({ kind: 'event' as const, sourceId: event.id })),
        ],
        changed.updatedAt,
      )
      recordTaskChange(changes, 'updated', changed)
      return changed
    },
  )
  return { task: taskRow(updated), resetRequired: false }
}

export function registerTaskChangeRepoRoutes(register: Register): void {
  register('task/changeRepo', changeRepo)
}
