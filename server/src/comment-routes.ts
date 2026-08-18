import { and, eq, gt, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { parseAttachmentRef } from './attachment-ref.js'
import { objectNotFound, parse, type Register } from './business-shared.js'
import type { CommittedChangeSet } from './committed-changes.js'
import { agents, attachments, computers, repos, taskEvents, tasks } from './db/schema.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { extractMentions } from './markdown-mentions.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { planAgentChanges, type RequestedTaskAgentChange } from './task-agent-changes.js'
import { lockTaskRows, recordTaskEvent, type TaskTransaction } from './task-events.js'
import { applyWorkflow } from './workflow-routes.js'

const HUMAN_OPTIONAL_CONTENT_ACTIONS = new Set([
  'approve-proposal',
  'accept',
  'end',
  'enter-privileged',
  'exit-privileged',
])

export function isHumanWorkflowContentOptional(action: string): boolean {
  return HUMAN_OPTIONAL_CONTENT_ACTIONS.has(action)
}

async function commentRow(db: Parameters<RpcHandler>[0]['deps']['db']['orm'], eventId: number) {
  const [event] = await db.select().from(taskEvents).where(eq(taskEvents.id, eventId)).limit(1)
  if (!event) objectNotFound('taskEvent', eventId)
  const [task] = await db.select().from(tasks).where(eq(tasks.id, event.taskId)).limit(1)
  if (!task) objectNotFound('task', event.taskId)
  const [row] = await enrichPullRequestLinks(db, [
    {
      id: event.id,
      repoId: task.repoId,
      taskId: event.taskId,
      authorId: event.authorId,
      authorType:
        event.authorType === 'agent' || event.authorType === 'system' ? event.authorType : 'human',
      content: event.content ?? '',
      createdAt: event.createdAt,
    },
  ])
  return { ...row, pullRequestLinks: row?.pullRequestLinks ?? [] }
}

async function projectSessionTarget(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
): Promise<void> {
  await (
    planSessionTarget as unknown as (
      tx: TaskTransaction,
      taskId: number,
      at: number,
      options: { endReason: 'agent_paused' },
      changes: CommittedChangeSet,
    ) => Promise<void>
  )(tx, taskId, Date.now(), { endReason: 'agent_paused' }, changes)
}

const commentCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      content: z.string(),
      attachmentRefs: z.array(z.string()).optional(),
      workflowAction: z.string().optional(),
    }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const humanMayOmitContent =
    author.type === 'human' &&
    input.content.length === 0 &&
    input.workflowAction !== undefined &&
    isHumanWorkflowContentOptional(input.workflowAction)
  if (
    (!input.workflowAction && input.content.length === 0) ||
    (input.workflowAction && !input.content.trim() && !humanMayOmitContent)
  )
    throw new RpcError('InvalidParams', 'Workflow action requires content')

  const refs = extractAttachmentRefs(input.content)
  if (JSON.stringify([...refs].sort()) !== JSON.stringify([...(input.attachmentRefs ?? [])].sort()))
    throw new RpcError('AttachmentReferenceMismatch', 'Attachment references differ')
  const attachmentIds = [...refs].map((ref) => parseAttachmentRef(ref).id)
  const mentions = extractMentions(input.content)
  const requestedTaskIds = [
    ...new Set([
      input.taskId,
      ...mentions.taskIds,
      ...(author.type === 'agent' && author.taskId !== null ? [author.taskId] : []),
    ]),
  ].sort((left, right) => left - right)
  const result = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      const lockedTasks = await lockTaskRows(tx, requestedTaskIds)
      const taskById = new Map(lockedTasks.map((task) => [task.id, task]))
      const current = taskById.get(input.taskId)
      if (!current) objectNotFound('task', input.taskId)

      if (attachmentIds.length > 0) {
        const ready = await tx
          .select({ id: attachments.id })
          .from(attachments)
          .where(inArray(attachments.id, attachmentIds))
        const readyIds = new Set(ready.map((attachment) => attachment.id))
        for (const ref of refs) {
          const attachmentId = parseAttachmentRef(ref).id
          if (!readyIds.has(attachmentId))
            throw new RpcError('AttachmentNotReady', 'Attachment is not ready', {
              attachmentRef: ref,
            })
        }
      }

      let membershipChanged = false
      if (current.status === 'open' && mentions.agentIds.length > 0) {
        const [repo] = await tx.select().from(repos).where(eq(repos.id, current.repoId)).limit(1)
        if (!repo) objectNotFound('repo', current.repoId)
        const mentionedAgents = await tx
          .select({
            id: agents.id,
            computerId: agents.computerId,
            deletedAt: computers.deletedAt,
          })
          .from(agents)
          .innerJoin(computers, eq(computers.id, agents.computerId))
          .where(inArray(agents.id, mentions.agentIds))
        const agentById = new Map(mentionedAgents.map((agent) => [agent.id, agent]))
        const requested: RequestedTaskAgentChange[] = []
        for (const agentId of mentions.agentIds) {
          const agent = agentById.get(agentId)
          if (!agent || current.agentIds.includes(agentId)) continue
          if (agent.deletedAt !== null)
            throw new RpcError('ComputerDeleted', 'Computer is deleted', {
              computerId: agent.computerId,
            })
          if (repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
            throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
              repoId: repo.id,
              repoComputerId: repo.computerId,
              agentId,
              agentComputerId: agent.computerId,
            })
          if (current.pausedAgentIds.includes(agentId)) {
            if (author.type === 'human') requested.push({ action: 'resume_agent', agentId })
          } else requested.push({ action: 'assign_agent', agentId })
        }
        if (requested.length > 0) {
          const planned = planAgentChanges(
            {
              agentIds: current.agentIds,
              pausedAgentIds: current.pausedAgentIds,
              executorAgentId: current.executorAgentId,
              reviewerAgentId: current.reviewerAgentId,
            },
            requested,
          )
          if (planned.changes.length > 0) {
            await recordTaskEvent(
              tx,
              {
                taskId: input.taskId,
                type: 'agents_updated',
                author,
                changes: planned.changes,
                task: planned.task,
              },
              changes,
            )
            await projectSessionTarget(tx, changes, input.taskId)
            membershipChanged = true
          }
        }
      }

      const refreshedRoot = (await lockTaskRows(tx, [input.taskId]))[0] ?? current
      const eventId = input.workflowAction
        ? await applyWorkflow(
            tx,
            changes,
            input.taskId,
            input.workflowAction,
            input.content,
            author,
            refreshedRoot,
            author.type === 'agent' && author.taskId !== null
              ? taskById.get(author.taskId)
              : undefined,
          )
        : await recordTaskEvent(
            tx,
            { taskId: input.taskId, type: 'comment', content: input.content, author },
            changes,
          )

      const wakeTaskIds = new Set<number>()
      for (const relatedTaskId of mentions.taskIds) {
        if (relatedTaskId === input.taskId || !taskById.has(relatedTaskId)) continue
        for (const [taskId, otherTaskId] of [
          [input.taskId, relatedTaskId],
          [relatedTaskId, input.taskId],
        ] as Array<[number, number]>) {
          const task = (await lockTaskRows(tx, [taskId]))[0]
          if (!task) objectNotFound('task', taskId)
          if (!task.relatedIds.includes(otherTaskId))
            await recordTaskEvent(
              tx,
              { taskId, type: 'tasks_linked', relatedTaskId: otherTaskId, author },
              changes,
            )
          wakeTaskIds.add(taskId)
        }
      }
      return { eventId, membershipChanged, wakeTaskIds: [...wakeTaskIds] }
    },
  )
  if (result.membershipChanged) ctx.deps.coordinator.enqueueTask(input.taskId)
  else ctx.deps.coordinator.wakeTask(input.taskId)
  for (const taskId of result.wakeTaskIds)
    if (taskId !== input.taskId) ctx.deps.coordinator.wakeTask(taskId)
  return commentRow(ctx.deps.db.orm, result.eventId)
}

const commentList: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      afterEventId: z.number().int().min(0).optional(),
    }),
    raw,
  )
  const rows = await ctx.deps.db.orm
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, input.taskId),
        gt(taskEvents.id, input.afterEventId ?? 0),
        inArray(taskEvents.type, [
          'comment',
          'auto_follow_up',
          'pull_request_merged',
          'workflow_action',
        ]),
      ),
    )
    .orderBy(taskEvents.id)
  return { items: await Promise.all(rows.map((row) => commentRow(ctx.deps.db.orm, row.id))) }
}

export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
  register('comment/list', commentList)
}
