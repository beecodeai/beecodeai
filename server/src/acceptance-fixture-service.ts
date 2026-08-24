import { and, eq } from 'drizzle-orm'
import { AcceptanceOwnedResourcesSchema } from './acceptance-contract.js'
import { deleteAcceptanceRunAgents } from './acceptance-fixture-agent.js'
import { createAcceptanceCaseFixture } from './acceptance-fixture-create.js'
import {
  type AcceptanceCleanupStatus,
  type AcceptanceSessionStopper,
  type AcceptanceTaskStorageCleaner,
  type AcceptanceWorkfileRecordResult,
  type CleanupAcceptanceFixtureInput,
  type CleanupAcceptanceRunInput,
  type CleanupAcceptanceTaskStorageInput,
  convergeOwnedFixturesServerState,
  type DeleteConfirmedAcceptanceFixtureInput,
  type EndAcceptanceFixtureInput,
  lockAcceptanceRun,
  type RecordAcceptanceWorkfileInput,
  readAcceptanceCleanupFact,
  readOwnedFixtureBindings,
  recordAcceptanceDaemonCleanup,
  requireOwnedTask,
} from './acceptance-fixture-shared.js'
import type { ServerOrm } from './db/database.js'
import {
  acceptanceRuns,
  agents,
  computers,
  sessions,
  taskEvents,
  tasks,
  workfiles,
} from './db/schema.js'

export class AcceptanceFixtureService {
  constructor(
    private readonly db: ServerOrm,
    private readonly cleaner: AcceptanceTaskStorageCleaner,
    private readonly stopper: AcceptanceSessionStopper,
  ) {}

  createCaseFixture(input: Parameters<typeof createAcceptanceCaseFixture>[1]) {
    return createAcceptanceCaseFixture(this.db, input)
  }

  async recordWorkfile(
    input: RecordAcceptanceWorkfileInput,
  ): Promise<AcceptanceWorkfileRecordResult> {
    return this.db.transaction(async (tx) => {
      const run = await lockAcceptanceRun(tx, input.runId)
      const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
      requireOwnedTask(resources, input.taskId)
      const [workfile] = await tx
        .select({ sourceAgentId: workfiles.sourceAgentId })
        .from(workfiles)
        .where(and(eq(workfiles.id, input.workfileId), eq(workfiles.sourceTaskId, input.taskId)))
      if (!workfile || !resources.agentIds.includes(workfile.sourceAgentId))
        throw new Error('Workfile is not owned by the acceptance run')
      if (resources.workfileIds.includes(input.workfileId)) return 'already-recorded'
      const next = AcceptanceOwnedResourcesSchema.parse({
        ...resources,
        workfileIds: [...resources.workfileIds, input.workfileId].sort(
          (left, right) => left - right,
        ),
      })
      await tx
        .update(acceptanceRuns)
        .set({ ownedResources: next, updatedAt: input.now })
        .where(eq(acceptanceRuns.id, input.runId))
      return 'recorded'
    })
  }

  async convergeSessionTerminal(
    input: EndAcceptanceFixtureInput,
  ): Promise<'awaiting-terminal' | 'terminal'> {
    const convergence = await this.db.transaction(async (tx) => {
      const run = await lockAcceptanceRun(tx, input.runId)
      const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
      const ownership = requireOwnedTask(resources, input.taskId)
      if (!resources.sessionIds.includes(input.sessionId))
        throw new Error('Session is not owned by the acceptance run')
      const [session] = await tx
        .select()
        .from(sessions)
        .where(and(eq(sessions.id, input.sessionId), eq(sessions.taskId, input.taskId)))
        .for('update')
      if (!session) {
        if (ownership.daemonCleanup === 'already-cleaned') return { status: 'terminal' as const }
        throw new Error('Owned acceptance Session not found')
      }
      if (session.computerId !== ownership.computerId)
        throw new Error('Acceptance Session Computer ownership is inconsistent')
      if (session.desiredState !== 'ended')
        await tx
          .update(sessions)
          .set({
            desiredState: 'ended',
            desiredReason: 'close',
            desiredEndedAt: input.now,
            updatedAt: input.now,
          })
          .where(eq(sessions.id, input.sessionId))
      await tx
        .update(tasks)
        .set({ status: 'closed', closedAt: input.now, updatedAt: input.now })
        .where(eq(tasks.id, input.taskId))
      if (session.lastStatus === 'ended') return { status: 'terminal' as const }
      const [computer] = await tx
        .select({ daemonEndpoint: computers.daemonEndpoint })
        .from(computers)
        .where(eq(computers.id, session.computerId))
      return { status: 'awaiting-terminal' as const, endpoint: computer?.daemonEndpoint ?? null }
    })
    if (convergence.status === 'terminal') return 'terminal'
    if (!convergence.endpoint) throw new Error('Acceptance Computer is offline')
    await this.stopper.stopSession({
      endpoint: convergence.endpoint,
      sessionId: input.sessionId,
      reason: 'close',
      requestId: input.requestId,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return 'awaiting-terminal'
  }

  async cleanupTaskStorage(
    input: CleanupAcceptanceTaskStorageInput,
  ): Promise<AcceptanceCleanupStatus> {
    const fact = await readAcceptanceCleanupFact(this.db, input.runId, input.taskId)
    if (fact.status === 'already-cleaned') return fact.status
    const result = await this.cleaner.cleanupTaskStorage({
      endpoint: fact.endpoint,
      taskId: input.taskId,
      requestId: input.requestId,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return recordAcceptanceDaemonCleanup(
      this.db,
      input.runId,
      input.taskId,
      result.status,
      input.now,
    )
  }

  async cleanupFixture(
    input: CleanupAcceptanceFixtureInput,
  ): Promise<'deleted' | 'already-deleted'> {
    const terminal = await this.convergeSessionTerminal(input)
    if (terminal !== 'terminal') throw new Error('Acceptance Session terminal ACK is incomplete')
    let cleanup = await this.cleanupTaskStorage(input)
    if (cleanup === 'cleaned') cleanup = await this.cleanupTaskStorage(input)
    if (cleanup !== 'already-cleaned')
      throw new Error('Daemon Task storage cleanup idempotence is not confirmed')
    return this.deleteConfirmedFixture(input)
  }

  async cleanupRun(input: CleanupAcceptanceRunInput): Promise<void> {
    const fixtures = await readOwnedFixtureBindings(this.db, input.runId)
    await convergeOwnedFixturesServerState(this.db, input.runId, fixtures, input.now)
    for (const fixture of fixtures) {
      input.signal?.throwIfAborted()
      await this.cleanupFixture({
        ...fixture,
        runId: input.runId,
        requestId: `${input.requestId}:task:${fixture.taskId}`,
        now: input.now,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    }
    await deleteAcceptanceRunAgents(this.db, input.runId)
  }

  async deleteConfirmedFixture(
    input: DeleteConfirmedAcceptanceFixtureInput,
  ): Promise<'deleted' | 'already-deleted'> {
    return this.db.transaction(async (tx) => {
      const run = await lockAcceptanceRun(tx, input.runId)
      const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
      const ownership = requireOwnedTask(resources, input.taskId)
      if (ownership.daemonCleanup !== 'already-cleaned')
        throw new Error('Daemon Task storage cleanup idempotence is not confirmed')
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
      if (!task) return 'already-deleted'
      if (task.agentIds.length !== 1 || !resources.agentIds.includes(task.agentIds[0]!))
        throw new Error('Acceptance Task Agent ownership is inconsistent')
      const agentId = task.agentIds[0]!
      const [agent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.acceptanceRunId, input.runId)))
      if (!agent) throw new Error('Owned acceptance Agent not found')
      const taskSessions = await tx.select().from(sessions).where(eq(sessions.taskId, input.taskId))
      if (taskSessions.some((session) => !resources.sessionIds.includes(session.id)))
        throw new Error('Acceptance Task Session ownership is inconsistent')
      await tx.delete(workfiles).where(eq(workfiles.sourceTaskId, input.taskId))
      await tx.delete(taskEvents).where(eq(taskEvents.taskId, input.taskId))
      await tx.delete(sessions).where(eq(sessions.taskId, input.taskId))
      await tx.delete(tasks).where(eq(tasks.id, input.taskId))
      return 'deleted'
    })
  }
}
