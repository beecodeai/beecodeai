import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  getRow,
  IdSchema,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  sql,
  stamp,
  taskRow,
} from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { isPrivilegedExecutor, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planAgentChanges } from './task-agent-changes.js'
import { recordTaskEvent } from './task-events.js'

const cleanupResponse = z.object({ status: z.enum(['cleaned', 'already-cleaned']) }).strict()

type ComputerTarget = {
  computerId: number
  daemonEndpoint: string | null
  computerDeletedAt: number | null
}

type SessionTarget = ComputerTarget & {
  id: number
  shouldStop: boolean
}

type ResetTargets = {
  sessions: SessionTarget[]
  computers: ComputerTarget[]
}

function hasNonSessionExecutionState(task: Record<string, unknown>): boolean {
  return (
    numberArray(task.agentIds).length > 0 ||
    numberArray(task.pausedAgentIds).length > 0 ||
    task.executorAgentId !== null ||
    task.reviewerAgentId !== null ||
    Boolean(task.privilegedMode) ||
    Boolean(task.autoFollowUpEnabled) ||
    task.autoFollowUpLastActivityAt !== null ||
    Boolean(task.isRecurring) ||
    task.recurrenceRule !== null ||
    task.dtstart !== null ||
    task.lastTriggeredAt !== null ||
    numberArray(task.recurringAgentIds).length > 0 ||
    task.nextRunAt !== null
  )
}

function requiresReset(db: ReturnType<typeof sql>, task: Record<string, unknown>): boolean {
  return (
    hasNonSessionExecutionState(task) ||
    Boolean(db.prepare('SELECT 1 FROM sessions WHERE taskId=? LIMIT 1').get(task.id))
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

function resetTaskExecution(
  db: ReturnType<typeof sql>,
  taskId: number,
  author: ReturnType<typeof resolveRequestAuthor>,
): ResetTargets {
  return db.transaction(() => {
    const task = getRow(db, 'tasks', taskId)
    if (!task) objectNotFound('task', taskId)
    const active = numberArray(task.agentIds)
    const paused = numberArray(task.pausedAgentIds)
    if (active.length > 0 || paused.length > 0) {
      const planned = planAgentChanges(
        {
          agentIds: active,
          pausedAgentIds: paused,
          executorAgentId: task.executorAgentId === null ? null : Number(task.executorAgentId),
          reviewerAgentId: task.reviewerAgentId === null ? null : Number(task.reviewerAgentId),
        },
        [...new Set([...active, ...paused])].map((agentId) => ({
          action: 'remove_agent' as const,
          agentId,
        })),
      )
      if (planned.changes.length > 0)
        recordTaskEvent(db, {
          taskId,
          type: 'agents_updated',
          author,
          changes: planned.changes,
          task: planned.task,
        })
    }
    const sessions = db
      .prepare(
        `SELECT s.id,s.computerId,c.daemonEndpoint,c.deletedAt AS computerDeletedAt,
                s.desiredState='active' AS shouldStop
         FROM sessions s JOIN computers c ON c.id=s.computerId
         WHERE s.taskId=? ORDER BY s.id`,
      )
      .all(taskId) as SessionTarget[]
    const computers = new Map<number, ComputerTarget>()
    for (const session of sessions) computers.set(session.computerId, session)
    for (const agentId of new Set([...active, ...paused])) {
      const agent = getRow(db, 'agents', agentId)
      if (!agent) continue
      const computer = getRow(db, 'computers', Number(agent.computerId))
      if (!computer) continue
      computers.set(Number(computer.id), {
        computerId: Number(computer.id),
        daemonEndpoint: computer.daemonEndpoint === null ? null : String(computer.daemonEndpoint),
        computerDeletedAt: computer.deletedAt === null ? null : Number(computer.deletedAt),
      })
    }
    const at = stamp()
    db.prepare(
      `UPDATE tasks SET agentIds='[]',pausedAgentIds='[]',executorAgentId=NULL,reviewerAgentId=NULL,
       privilegedMode=0,autoFollowUpEnabled=0,autoFollowUpLastActivityAt=NULL,isRecurring=0,
       recurrenceRule=NULL,dtstart=NULL,lastTriggeredAt=NULL,recurringAgentIds='[]',nextRunAt=NULL,updatedAt=?
       WHERE id=?`,
    ).run(at, taskId)
    db.prepare(
      `UPDATE sessions SET desiredState='ended',desiredReason='task_lifecycle',desiredEndedAt=?,updatedAt=?
       WHERE taskId=? AND desiredState='active'`,
    ).run(at, at, taskId)
    return { sessions, computers: [...computers.values()] }
  })()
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
  const db = sql(ctx)
  const current = getRow(db, 'tasks', input.id)
  if (!current) objectNotFound('task', input.id)
  const target = getRow(db, 'repos', input.repoId)
  if (!target || target.repoType === 'systemTest') objectNotFound('repo', input.repoId)
  const author = resolveRequestAuthor(ctx)
  if (author.type === 'agent' && !isPrivilegedExecutor(db, author))
    throw new RpcError('PermissionDenied', 'Changing Task Repo requires privileged executor')

  if (current.repoId === input.repoId) return { task: taskRow(current), resetRequired: false }

  if (requiresReset(db, current) && input.confirmReset !== true)
    return { task: taskRow(current), resetRequired: true }

  const originalRepoId = Number(current.repoId)
  const resetTargets =
    input.confirmReset === true
      ? resetTaskExecution(db, input.id, author)
      : { sessions: [], computers: [] }
  for (const session of resetTargets.sessions) {
    if (!session.shouldStop) continue
    if (session.computerDeletedAt !== null || !session.daemonEndpoint)
      throw new RpcError('ComputerOffline', 'Computer is offline', {
        computerId: session.computerId,
      })
    try {
      await ctx.deps.daemonClient.stop(
        session.daemonEndpoint,
        { sessionId: session.id, reason: 'task_lifecycle' },
        randomUUID(),
      )
    } catch (error) {
      daemonError(error, session.computerId)
    }
  }
  for (const computer of resetTargets.computers) {
    try {
      await ctx.deps.daemonClient.transient(
        computer.daemonEndpoint as string,
        'task/cleanup',
        { taskId: input.id },
        cleanupResponse,
        randomUUID(),
      )
    } catch (error) {
      daemonError(error, computer.computerId)
    }
  }

  const updated = db.transaction(() => {
    const task = getRow(db, 'tasks', input.id)
    if (!task) objectNotFound('task', input.id)
    const currentSessionIds = (
      db.prepare('SELECT id FROM sessions WHERE taskId=? ORDER BY id').all(input.id) as Array<{
        id: number
      }>
    ).map((row) => row.id)
    const capturedSessionIds = resetTargets.sessions.map((session) => session.id)
    if (
      task.repoId !== originalRepoId ||
      hasNonSessionExecutionState(task) ||
      currentSessionIds.length !== capturedSessionIds.length ||
      currentSessionIds.some((id, index) => id !== capturedSessionIds[index])
    )
      throw new RpcError('ObjectInUse', 'Task execution state changed during Repo reset')
    db.prepare('DELETE FROM sessions WHERE taskId=?').run(input.id)
    const at = stamp()
    db.prepare('UPDATE tasks SET repoId=?,updatedAt=? WHERE id=?').run(input.repoId, at, input.id)
    return taskRow(getRow(db, 'tasks', input.id) as Record<string, unknown>)
  })()
  return { task: updated, resetRequired: false }
}

export function registerTaskChangeRepoRoutes(register: Register): void {
  register('task/changeRepo', changeRepo)
}
