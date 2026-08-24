import { and, arrayContains, eq, inArray, or } from 'drizzle-orm'
import type { AcceptanceOwnedResources, AcceptanceTarget } from './acceptance-contract.js'
import { type AcceptanceTransaction, lockAcceptanceRun } from './acceptance-fixture-shared.js'
import type { ServerOrm } from './db/database.js'
import { agents, memories, sessions, tasks } from './db/schema.js'

export async function ensureAcceptanceTargetAgent(input: {
  tx: AcceptanceTransaction
  runId: number
  targetIndex: number
  target: AcceptanceTarget
  resources: AcceptanceOwnedResources
  now: number
}): Promise<{ agentId: number; agentIds: number[] }> {
  const existingId = input.resources.agentIds[input.targetIndex]
  if (existingId !== undefined) {
    const [agent] = await input.tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, existingId), eq(agents.acceptanceRunId, input.runId)))
    if (
      !agent ||
      agent.computerId !== input.target.computerId ||
      agent.runtimeType !== input.target.runtimeType ||
      agent.providerId !==
        (input.target.model.kind === 'provider' ? input.target.model.providerId : null) ||
      agent.builtinModel !==
        (input.target.model.kind === 'builtin' ? input.target.model.modelId : '')
    )
      throw new Error('Acceptance target Agent ownership is inconsistent')
    return { agentId: agent.id, agentIds: input.resources.agentIds }
  }
  if (input.targetIndex !== input.resources.agentIds.length)
    throw new Error('Acceptance target Agents must be created in target order')
  const [agent] = await input.tx
    .insert(agents)
    .values({
      computerId: input.target.computerId,
      name: `Acceptance run ${input.runId} target ${input.targetIndex + 1}`,
      runtimeType: input.target.runtimeType,
      providerId: input.target.model.kind === 'provider' ? input.target.model.providerId : null,
      builtinModel: input.target.model.kind === 'builtin' ? input.target.model.modelId : '',
      acceptanceRunId: input.runId,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .returning({ id: agents.id })
  if (!agent) throw new Error('Acceptance Agent insert returned no row')
  return { agentId: agent.id, agentIds: [...input.resources.agentIds, agent.id] }
}

export async function deleteAcceptanceRunAgents(db: ServerOrm, runId: number): Promise<void> {
  await db.transaction(async (tx) => {
    const run = await lockAcceptanceRun(tx, runId)
    const taskIds = run.ownedResources.tasks.map((task) => task.taskId)
    if (taskIds.length > 0) {
      const remaining = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, taskIds))
      if (remaining.length > 0) throw new Error('Acceptance Tasks remain before Agent cleanup')
    }
    if (run.ownedResources.agentIds.length === 0) return
    const taskReferences = run.ownedResources.agentIds.flatMap((agentId) => [
      arrayContains(tasks.agentIds, [agentId]),
      arrayContains(tasks.pausedAgentIds, [agentId]),
      eq(tasks.executorAgentId, agentId),
      eq(tasks.reviewerAgentId, agentId),
      arrayContains(tasks.recurringAgentIds, [agentId]),
    ])
    const taskUse = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(or(...taskReferences))
      .limit(1)
    const sessionUse = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(inArray(sessions.agentId, run.ownedResources.agentIds))
      .limit(1)
    const memoryUse = await tx
      .select({ id: memories.id })
      .from(memories)
      .where(
        or(
          inArray(memories.agentId, run.ownedResources.agentIds),
          inArray(memories.createdAgentId, run.ownedResources.agentIds),
        ),
      )
      .limit(1)
    if (taskUse.length > 0 || sessionUse.length > 0 || memoryUse.length > 0)
      throw new Error('Acceptance Agent is referenced outside the run')
    await tx
      .delete(agents)
      .where(
        and(eq(agents.acceptanceRunId, runId), inArray(agents.id, run.ownedResources.agentIds)),
      )
  })
}
