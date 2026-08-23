import { and, eq } from 'drizzle-orm'
import { AcceptanceOwnedResourcesSchema, AcceptanceTargetSchema } from './acceptance-contract.js'
import { ensureAcceptanceTargetAgent } from './acceptance-fixture-agent.js'
import {
  type AcceptanceFixture,
  type CreateAcceptanceFixtureInput,
  lockAcceptanceRun,
  readExistingAcceptanceFixture,
} from './acceptance-fixture-shared.js'
import type { ServerOrm } from './db/database.js'
import { acceptanceCases, acceptanceRuns, sessions, tasks } from './db/schema.js'
import { ensureSystemTestRepo } from './system-test-repo.js'
import { recordTaskEvent } from './task-events.js'

export async function createAcceptanceCaseFixture(
  db: ServerOrm,
  input: CreateAcceptanceFixtureInput,
): Promise<AcceptanceFixture> {
  const systemTestRepoId = await ensureSystemTestRepo(db)
  return db.transaction(async (tx) => {
    const run = await lockAcceptanceRun(tx, input.runId)
    if (run.status !== 'running') throw new Error('Acceptance run is not running')
    const [acceptanceCase] = await tx
      .select()
      .from(acceptanceCases)
      .where(and(eq(acceptanceCases.id, input.caseId), eq(acceptanceCases.runId, input.runId)))
      .for('update')
    if (!acceptanceCase) throw new Error('Acceptance case not found')
    if (!['queued', 'running'].includes(acceptanceCase.status))
      throw new Error('Acceptance case cannot create a fixture')
    const targetIndex =
      acceptanceCase.scope === 'target'
        ? acceptanceCase.targetIndex
        : acceptanceCase.representativeTargetIndex
    if (targetIndex === null) throw new Error('Acceptance case has no target')
    const target = AcceptanceTargetSchema.parse(run.targets[targetIndex])
    const resources = AcceptanceOwnedResourcesSchema.parse(run.ownedResources)
    if (acceptanceCase.taskId !== null || acceptanceCase.sessionId !== null)
      return readExistingAcceptanceFixture({
        tx,
        taskId: acceptanceCase.taskId,
        sessionId: acceptanceCase.sessionId,
        computerId: target.computerId,
        resources,
      })

    const agent = await ensureAcceptanceTargetAgent({
      tx,
      runId: input.runId,
      targetIndex,
      target,
      resources,
      now: input.now,
    })
    const [task] = await tx
      .insert(tasks)
      .values({
        repoId: systemTestRepoId,
        title: `Acceptance case ${input.caseId}`,
        description: 'Temporary Task for Runtime acceptance verification.',
        status: 'open',
        agentIds: [agent.agentId],
        executorAgentId: agent.agentId,
        workflowStage: 'developing',
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('Acceptance Task insert returned no row')
    const [session] = await tx
      .insert(sessions)
      .values({
        taskId: task.id,
        agentId: agent.agentId,
        computerId: target.computerId,
        desiredState: 'active',
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning({ id: sessions.id })
    if (!session) throw new Error('Acceptance Session insert returned no row')
    await recordTaskEvent(tx, {
      taskId: task.id,
      type: 'task_created',
      author: { type: 'system', id: null, taskId: null },
      at: input.now,
    })
    const nextResources = AcceptanceOwnedResourcesSchema.parse({
      ...resources,
      agentIds: agent.agentIds,
      tasks: [
        ...resources.tasks,
        { taskId: task.id, computerId: target.computerId, daemonCleanup: 'pending' },
      ],
      sessionIds: [...resources.sessionIds, session.id],
    })
    await tx
      .update(acceptanceRuns)
      .set({ ownedResources: nextResources, updatedAt: input.now })
      .where(eq(acceptanceRuns.id, input.runId))
    await tx
      .update(acceptanceCases)
      .set({ taskId: task.id, sessionId: session.id, updatedAt: input.now })
      .where(eq(acceptanceCases.id, input.caseId))
    return {
      agentId: agent.agentId,
      taskId: task.id,
      sessionId: session.id,
      computerId: target.computerId,
    }
  })
}
