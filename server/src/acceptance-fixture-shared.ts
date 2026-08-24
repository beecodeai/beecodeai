import { and, eq, inArray } from 'drizzle-orm'
import {
  type AcceptanceOwnedResources,
  AcceptanceOwnedResourcesSchema,
} from './acceptance-contract.js'
import {
  type AcceptanceTransaction,
  findAcceptanceRunForUpdate,
} from './acceptance-repository-shared.js'
import type { ServerOrm } from './db/database.js'
import { acceptanceCases, acceptanceRuns, computers, sessions, tasks } from './db/schema.js'

export type { AcceptanceTransaction } from './acceptance-repository-shared.js'
export type AcceptanceCleanupStatus = 'cleaned' | 'already-cleaned'
export type AcceptanceWorkfileRecordResult = 'recorded' | 'already-recorded'

export interface AcceptanceTaskStorageCleaner {
  cleanupTaskStorage(input: {
    endpoint: string
    taskId: number
    requestId: string
    signal?: AbortSignal
  }): Promise<{ status: AcceptanceCleanupStatus }>
}

export interface AcceptanceSessionStopper {
  stopSession(input: {
    endpoint: string
    sessionId: number
    reason: 'close'
    requestId: string
    signal?: AbortSignal
  }): Promise<{ status: 'stopped' | 'already_stopped' }>
}

export interface AcceptanceFixture {
  agentId: number
  taskId: number
  sessionId: number
  computerId: number
}

export interface CreateAcceptanceFixtureInput {
  runId: number
  caseId: number
  now: number
}

export interface RecordAcceptanceWorkfileInput {
  runId: number
  taskId: number
  workfileId: number
  now: number
}

export interface EndAcceptanceFixtureInput {
  runId: number
  taskId: number
  sessionId: number
  now: number
  requestId: string
  signal?: AbortSignal
}

export interface CleanupAcceptanceTaskStorageInput {
  runId: number
  taskId: number
  requestId: string
  now: number
  signal?: AbortSignal
}

export type CleanupAcceptanceFixtureInput = EndAcceptanceFixtureInput

export interface CleanupAcceptanceRunInput {
  runId: number
  requestId: string
  now: number
  signal?: AbortSignal
}

export interface DeleteConfirmedAcceptanceFixtureInput {
  runId: number
  taskId: number
}

export async function lockAcceptanceRun(tx: AcceptanceTransaction, runId: number) {
  const run = await findAcceptanceRunForUpdate(tx, runId)
  if (!run) throw new Error('Acceptance run not found')
  return run
}

export function requireOwnedTask(resources: AcceptanceOwnedResources, taskId: number) {
  const task = AcceptanceOwnedResourcesSchema.parse(resources).tasks.find(
    (candidate) => candidate.taskId === taskId,
  )
  if (!task) throw new Error('Task is not owned by the acceptance run')
  return task
}

export async function readExistingAcceptanceFixture(input: {
  tx: AcceptanceTransaction
  taskId: number | null
  sessionId: number | null
  computerId: number
  resources: AcceptanceOwnedResources
}): Promise<AcceptanceFixture> {
  if (input.taskId === null || input.sessionId === null)
    throw new Error('Acceptance case binding is partial')
  requireOwnedTask(input.resources, input.taskId)
  if (!input.resources.sessionIds.includes(input.sessionId))
    throw new Error('Acceptance Session is not owned')
  const [session] = await input.tx
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, input.sessionId), eq(sessions.taskId, input.taskId)))
  if (
    !session ||
    session.computerId !== input.computerId ||
    !input.resources.agentIds.includes(session.agentId)
  )
    throw new Error('Acceptance fixture binding is inconsistent')
  return {
    agentId: session.agentId,
    taskId: input.taskId,
    sessionId: input.sessionId,
    computerId: input.computerId,
  }
}

export async function readAcceptanceCleanupFact(db: ServerOrm, runId: number, taskId: number) {
  return db.transaction(async (tx) => {
    const run = await lockAcceptanceRun(tx, runId)
    const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
    const ownership = requireOwnedTask(resources, taskId)
    if (ownership.daemonCleanup === 'already-cleaned')
      return { endpoint: '', status: ownership.daemonCleanup }
    const taskSessions = await tx.select().from(sessions).where(eq(sessions.taskId, taskId))
    if (
      taskSessions.length === 0 ||
      taskSessions.some(
        (session) =>
          !resources.sessionIds.includes(session.id) ||
          session.desiredState !== 'ended' ||
          session.lastStatus !== 'ended',
      )
    )
      throw new Error('Acceptance Session terminal ACK is incomplete')
    const [computer] = await tx
      .select({ daemonEndpoint: computers.daemonEndpoint })
      .from(computers)
      .where(eq(computers.id, ownership.computerId))
    if (!computer?.daemonEndpoint) throw new Error('Acceptance Computer is offline')
    return { endpoint: computer.daemonEndpoint, status: ownership.daemonCleanup }
  })
}

export async function recordAcceptanceDaemonCleanup(
  db: ServerOrm,
  runId: number,
  taskId: number,
  status: AcceptanceCleanupStatus,
  now: number,
) {
  return db.transaction(async (tx) => {
    const run = await lockAcceptanceRun(tx, runId)
    const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
    const current = requireOwnedTask(resources, taskId)
    if (current.daemonCleanup === 'already-cleaned') return current.daemonCleanup
    if (current.daemonCleanup === 'cleaned' && status !== 'already-cleaned')
      throw new Error('Daemon Task storage cleanup idempotence is not confirmed')
    const next = AcceptanceOwnedResourcesSchema.parse({
      ...resources,
      tasks: resources.tasks.map((task) =>
        task.taskId === taskId ? { ...task, daemonCleanup: status } : task,
      ),
    })
    await tx
      .update(acceptanceRuns)
      .set({ ownedResources: next, updatedAt: now })
      .where(eq(acceptanceRuns.id, runId))
    return status
  })
}

export async function readOwnedFixtureBindings(db: ServerOrm, runId: number) {
  return db.transaction(async (tx) => {
    const run = await lockAcceptanceRun(tx, runId)
    const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
    const cases = await tx
      .select({ taskId: acceptanceCases.taskId, sessionId: acceptanceCases.sessionId })
      .from(acceptanceCases)
      .where(eq(acceptanceCases.runId, runId))
    return resources.tasks.map((task) => {
      const matches = cases.filter((item) => item.taskId === task.taskId)
      const [match] = matches
      if (matches.length !== 1 || !match || match.sessionId === null)
        throw new Error('Acceptance Task has no unique canonical Session binding')
      if (!resources.sessionIds.includes(match.sessionId))
        throw new Error('Acceptance Session is not owned by the acceptance run')
      return { taskId: task.taskId, sessionId: match.sessionId }
    })
  })
}

export async function convergeOwnedFixturesServerState(
  db: ServerOrm,
  runId: number,
  fixtures: Array<{ taskId: number; sessionId: number }>,
  now: number,
): Promise<void> {
  if (fixtures.length === 0) return
  await db.transaction(async (tx) => {
    const run = await lockAcceptanceRun(tx, runId)
    const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
    const sessionRows = await tx
      .select()
      .from(sessions)
      .where(
        inArray(
          sessions.id,
          fixtures.map((fixture) => fixture.sessionId),
        ),
      )
      .for('update')
    const taskRows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        inArray(
          tasks.id,
          fixtures.map((fixture) => fixture.taskId),
        ),
      )
      .for('update')
    for (const fixture of fixtures) {
      const ownership = requireOwnedTask(resources, fixture.taskId)
      if (!resources.sessionIds.includes(fixture.sessionId))
        throw new Error('Session is not owned by the acceptance run')
      const session = sessionRows.find((candidate) => candidate.id === fixture.sessionId)
      const taskExists = taskRows.some((candidate) => candidate.id === fixture.taskId)
      if (!session && !taskExists) continue
      if (
        !session ||
        !taskExists ||
        session.taskId !== fixture.taskId ||
        session.computerId !== ownership.computerId
      )
        throw new Error('Acceptance Session ownership is inconsistent')
    }
    await tx
      .update(sessions)
      .set({
        desiredState: 'ended',
        desiredReason: 'close',
        desiredEndedAt: now,
        updatedAt: now,
      })
      .where(
        inArray(
          sessions.id,
          fixtures.map((fixture) => fixture.sessionId),
        ),
      )
    await tx
      .update(tasks)
      .set({ status: 'closed', closedAt: now, updatedAt: now })
      .where(
        inArray(
          tasks.id,
          fixtures.map((fixture) => fixture.taskId),
        ),
      )
  })
}
