import { and, desc, eq, exists, gt, inArray, ne } from 'drizzle-orm'
import { z } from 'zod'
import { parseAttachmentRef } from './attachment-ref.js'
import { IdSchema, objectNotFound, parse, type Register, taskRow } from './business-shared.js'
import type { CommittedChangeSet } from './committed-changes.js'
import {
  agents,
  attachments,
  computers,
  repos,
  taskEvents as taskEventsTable,
  tasks,
} from './db/schema.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { extractMentions } from './markdown-mentions.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { recurringCursor } from './recurrence.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { planAgentChanges, type RequestedTaskAgentChange } from './task-agent-changes.js'
import { lockTaskRows, recordTaskEvent, type TaskTransaction, taskEventRow } from './task-events.js'

async function projectSessionTarget(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  at: number,
  options?: { endReason?: 'agent_paused' },
): Promise<void> {
  await (
    planSessionTarget as unknown as (
      tx: TaskTransaction,
      taskId: number,
      at: number,
      options: { endReason?: 'agent_paused' } | undefined,
      changes: CommittedChangeSet,
    ) => Promise<void>
  )(tx, taskId, at, options, changes)
}

const taskCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      repoId: IdSchema,
      title: z.string().trim().min(1),
      description: z.string().optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
    }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const at = Date.now()
  const description = input.description ?? ''
  const mentions = extractMentions(description)
  const attachmentIds = [...extractAttachmentRefs(description)]
    .map((ref) => parseAttachmentRef(ref).id)
    .sort()
  const nextRunAt = recurringCursor({
    enabled: input.isRecurring ?? false,
    recurrenceRule: input.recurrenceRule ?? null,
    dtstart: input.dtstart ?? null,
  })
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const [repo] = await tx.select().from(repos).where(eq(repos.id, input.repoId)).limit(1)
    if (!repo || repo.repoType === 'systemTest') objectNotFound('repo', input.repoId)
    const claimed =
      attachmentIds.length === 0
        ? []
        : await tx
            .select()
            .from(attachments)
            .where(inArray(attachments.id, attachmentIds))
            .orderBy(attachments.id)
            .for('update')
    const byId = new Map(claimed.map((attachment) => [attachment.id, attachment]))
    for (const attachmentId of attachmentIds) {
      const attachment = byId.get(attachmentId)
      if (!attachment) objectNotFound('attachment', attachmentId)
      if (attachment.taskId !== null)
        throw new RpcError('ObjectInUse', 'Attachment already belongs to another Task')
    }
    const [created] = await tx
      .insert(tasks)
      .values({
        repoId: input.repoId,
        title: input.title,
        description,
        status: 'open',
        createdAt: at,
        updatedAt: at,
        isRecurring: input.isRecurring ?? false,
        recurrenceRule: input.recurrenceRule ?? null,
        dtstart: input.dtstart ?? null,
        recurringAgentIds: input.recurringAgentIds ?? [],
        nextRunAt,
        credentialIds: mentions.credentialIds,
        referencedRepoIds: mentions.repoIds,
      })
      .returning()
    if (!created) throw new Error('Task insert returned no row')
    if (attachmentIds.length > 0)
      await tx
        .update(attachments)
        .set({ taskId: created.id })
        .where(inArray(attachments.id, attachmentIds))
    await recordTaskEvent(tx, { taskId: created.id, type: 'task_created', author, at }, changes)
    return (await lockTaskRows(tx, [created.id]))[0] ?? created
  })
  ctx.deps.coordinator.wakeTask(task.id)
  return taskRow(task)
}

export const taskGet: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const [task] = await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!task) objectNotFound('task', input.id)
  return taskRow(task)
}

const taskList: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z
      .object({
        repoId: IdSchema.optional(),
        status: z.enum(['open', 'closed']).optional(),
        isRecurring: z.boolean().optional(),
      })
      .strict(),
    raw,
  )
  const conditions = [
    exists(
      ctx.deps.db.orm
        .select({ id: repos.id })
        .from(repos)
        .where(and(eq(repos.id, tasks.repoId), ne(repos.repoType, 'systemTest'))),
    ),
  ]
  if (input.repoId !== undefined) conditions.push(eq(tasks.repoId, input.repoId))
  if (input.status !== undefined) conditions.push(eq(tasks.status, input.status))
  if (input.isRecurring !== undefined) conditions.push(eq(tasks.isRecurring, input.isRecurring))
  const rows = await ctx.deps.db.orm
    .select()
    .from(tasks)
    .where(and(...conditions))
    .orderBy(desc(tasks.createdAt))
  return { items: rows.map(taskRow) }
}

const taskEvents: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      afterEventId: z.number().int().min(0).optional(),
    }),
    raw,
  )
  const rows = await ctx.deps.db.orm
    .select()
    .from(taskEventsTable)
    .where(
      and(
        eq(taskEventsTable.taskId, input.taskId),
        gt(taskEventsTable.id, input.afterEventId ?? 0),
      ),
    )
    .orderBy(taskEventsTable.id)
  return {
    items: await enrichPullRequestLinks(ctx.deps.db.orm, rows.map(taskEventRow)),
  }
}

const changeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assign_agent'), agentId: IdSchema }),
  z.object({ action: z.literal('pause_agent'), agentId: IdSchema }),
  z.object({ action: z.literal('resume_agent'), agentId: IdSchema }),
  z.object({ action: z.literal('remove_agent'), agentId: IdSchema }),
  z.object({
    action: z.literal('assign_role'),
    role: z.enum(['executor', 'reviewer']),
    toAgentId: IdSchema,
  }),
])

const updateAgents: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ id: z.number().int().positive(), changes: z.array(changeSchema).min(1) }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const requested = input.changes as RequestedTaskAgentChange[]
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const lockedTasks = await lockTaskRows(tx, [
      input.id,
      ...(author.type === 'agent' && author.taskId !== null ? [author.taskId] : []),
    ])
    const taskById = new Map(lockedTasks.map((task) => [task.id, task]))
    const current = taskById.get(input.id)
    if (!current) objectNotFound('task', input.id)
    if (author.type === 'agent') {
      const authorTask = author.taskId === null ? undefined : taskById.get(author.taskId)
      const privileged =
        authorTask?.status === 'open' &&
        authorTask.privilegedMode &&
        authorTask.executorAgentId === author.id &&
        authorTask.agentIds.includes(author.id)
      if (!privileged) throw new RpcError('PermissionDenied', 'Only Boss may update Task agents')
    }
    const planned = planAgentChanges(
      {
        agentIds: current.agentIds,
        pausedAgentIds: current.pausedAgentIds,
        executorAgentId: current.executorAgentId,
        reviewerAgentId: current.reviewerAgentId,
      },
      requested,
    )
    const affectedAgentIds = [
      ...new Set(
        requested.flatMap((change) =>
          change.action === 'assign_role' ? [change.toAgentId] : [change.agentId],
        ),
      ),
    ]
    const rows =
      affectedAgentIds.length === 0
        ? []
        : await tx
            .select({
              id: agents.id,
              computerId: agents.computerId,
              deletedAt: computers.deletedAt,
            })
            .from(agents)
            .innerJoin(computers, eq(computers.id, agents.computerId))
            .where(inArray(agents.id, affectedAgentIds))
    const byId = new Map(rows.map((row) => [row.id, row]))
    for (const agentId of affectedAgentIds) {
      const agent = byId.get(agentId)
      if (!agent) objectNotFound('agent', agentId)
      if (agent.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
    }
    const [repo] = await tx.select().from(repos).where(eq(repos.id, current.repoId)).limit(1)
    if (!repo) objectNotFound('repo', current.repoId)
    if (repo.repoType === 'local_path')
      for (const agentId of affectedAgentIds) {
        if (!planned.task.agentIds.includes(agentId)) continue
        const agent = byId.get(agentId)
        if (agent && agent.computerId !== repo.computerId)
          throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
            repoId: repo.id,
            repoComputerId: repo.computerId,
            agentId,
            agentComputerId: agent.computerId,
          })
      }
    if (planned.changes.length > 0)
      await recordTaskEvent(
        tx,
        {
          taskId: input.id,
          type: 'agents_updated',
          author,
          changes: planned.changes,
          task: planned.task,
        },
        changes,
      )
    await projectSessionTarget(tx, changes, input.id, Date.now(), { endReason: 'agent_paused' })
    return (await lockTaskRows(tx, [input.id]))[0] ?? current
  })
  ctx.deps.coordinator.wakeTask(input.id)
  return taskRow(task)
}

export function registerTaskRoutes(register: Register) {
  register('task/create', taskCreate)
  register('task/get', taskGet)
  register('task/list', taskList)
  register('task/getEvents', taskEvents)
  register('task/updateAgents', updateAgents)
}
