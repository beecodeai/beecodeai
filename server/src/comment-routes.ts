import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { parseAttachmentRef } from './attachment-ref.js'
import { objectNotFound, parse, type Register } from './business-shared.js'
import { agents, attachments, computers, repos, taskEvents, tasks } from './db/schema.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { extractMentions } from './markdown-mentions.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { canUseRepo, isRepoOwnerCandidate, resolveRepoReadActor } from './repo-visibility.js'
import { isParentExecutorOf, resolveRequestAuthor } from './request-author-context.js'
import { assertTaskAccess } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import {
  type AppliedTaskAgentChange,
  planAgentChanges,
  type RequestedTaskAgentChange,
  type TaskAgentSnapshot,
  taskAgentChangeSchema,
} from './task-agent-changes.js'
import {
  activeUserIdsInOrder,
  assertAllowedTaskAgentIds,
  recordDirectMention,
} from './task-collaboration.js'
import { lockTaskRows, recordTaskEvent } from './task-events.js'
import { applyWorkflow } from './workflow-routes.js'

export function isHumanWorkflowContentOptional(_action: string): boolean {
  return true
}

async function commentRow(
  db: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  eventId: number,
  includeWorkflowMetadata = false,
) {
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
  return {
    ...row,
    pullRequestLinks: row?.pullRequestLinks ?? [],
    ...(event.agentChanges === null
      ? {}
      : {
          agentChanges:
            typeof event.agentChanges === 'string'
              ? (JSON.parse(event.agentChanges) as unknown)
              : event.agentChanges,
        }),
    ...(event.reactionToEventId === null ? {} : { reactionToEventId: event.reactionToEventId }),
    ...(includeWorkflowMetadata && event.type === 'workflow_action'
      ? {
          workflowAction: event.workflowAction,
          oldStage: event.oldStage,
          newStage: event.newStage,
        }
      : {}),
  }
}

const commentCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      content: z.string(),
      attachmentRefs: z.array(z.string()).optional(),
      workflowAction: z.string().optional(),
      agentChanges: z.array(taskAgentChangeSchema).min(1).optional(),
      // 带此字段即为轻回复（type='reaction'），指向同任务内一条既有事件。
      reactionToEventId: z.number().int().positive().optional(),
    }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const actor = await resolveRepoReadActor(ctx)
  const hasAgentChanges = input.agentChanges !== undefined
  const isReaction = input.reactionToEventId !== undefined
  if (isReaction) {
    if (
      input.workflowAction !== undefined ||
      hasAgentChanges ||
      (input.attachmentRefs?.length ?? 0) > 0
    )
      throw new RpcError(
        'InvalidParams',
        'Reaction cannot combine with workflow action, agent changes or attachments',
      )
    if (!input.content.trim() || Buffer.byteLength(input.content, 'utf8') > 8)
      throw new RpcError('InvalidParams', 'Reaction content must be 1..8 UTF-8 bytes')
  }
  const humanMayOmitWorkflowContent = author.type === 'human' && input.workflowAction !== undefined
  // 纯成员指令（agentChanges）允许空正文；Human 的 workflow 动作正文可选，Agent 仍必填。
  if (
    (!input.workflowAction && !hasAgentChanges && input.content.length === 0) ||
    (input.workflowAction && !input.content.trim() && !humanMayOmitWorkflowContent)
  )
    throw new RpcError('InvalidParams', 'Workflow action requires content')

  const refs = isReaction ? new Set<string>() : extractAttachmentRefs(input.content)
  const attachmentIds = [...refs].map((ref) => parseAttachmentRef(ref).id)
  const mentions = isReaction ? extractMentions('') : extractMentions(input.content)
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
      if (!actor) throw new RpcError('AuthenticationRequired', 'Authentication is required')
      const accessActor = actor
      const authorTaskForAccess =
        author.type === 'agent' && author.taskId !== null ? taskById.get(author.taskId) : undefined
      // 任务访问 = 库成员 ∪ 父 executor（直属子任务，含跨库）。
      if (!isParentExecutorOf(author, authorTaskForAccess, current))
        await assertTaskAccess(tx, accessActor, input.taskId)

      if (isReaction) {
        const [target] = await tx
          .select({ id: taskEvents.id })
          .from(taskEvents)
          .where(
            and(eq(taskEvents.id, input.reactionToEventId!), eq(taskEvents.taskId, input.taskId)),
          )
          .limit(1)
        if (!target) throw new RpcError('InvalidParams', 'Reaction target event not found')
      }

      if (attachmentIds.length > 0) {
        const ready = await tx
          .select({
            id: attachments.id,
            taskId: attachments.taskId,
            isTemporaryCredential: attachments.isTemporaryCredential,
            contentDeletedAt: attachments.contentDeletedAt,
          })
          .from(attachments)
          .where(inArray(attachments.id, attachmentIds))
        const readyIds = new Set(ready.map((attachment) => attachment.id))
        for (const ref of refs) {
          const attachmentId = parseAttachmentRef(ref).id
          const attachment = ready.find((item) => item.id === attachmentId)
          if (!readyIds.has(attachmentId) || attachment?.contentDeletedAt !== null)
            throw new RpcError('AttachmentNotReady', 'Attachment is not ready', {
              attachmentRef: ref,
            })
          if (attachment?.isTemporaryCredential && attachment.taskId !== input.taskId)
            throw new RpcError(
              'AttachmentReferenceMismatch',
              'Temporary credential belongs to another Task',
              { attachmentRef: ref },
            )
        }
      }

      let membershipChanged = false
      // 显式成员/职责指令与正文 mention 的自动加入/恢复合并成同一次规划，
      // 规范化后的 applied changes 内联进本条评论/流程动作事件。
      let memberChanges: AppliedTaskAgentChange[] | undefined
      let memberTask: TaskAgentSnapshot | undefined
      const requested: RequestedTaskAgentChange[] = []
      const explicitMembershipAgentIds = new Set<number>()
      if (input.agentChanges) {
        if (current.status !== 'open')
          throw new RpcError('InvalidParams', 'Agent changes require an open Task')
        requested.push(...input.agentChanges)
        for (const change of input.agentChanges)
          if (change.action !== 'assign_role') explicitMembershipAgentIds.add(change.agentId)
      }

      if (current.status === 'open' && mentions.agentIds.length > 0) {
        const [repo] = await tx.select().from(repos).where(eq(repos.id, current.repoId)).limit(1)
        if (!repo) objectNotFound('repo', current.repoId)
        const candidateAgentIds = mentions.agentIds.filter(
          (agentId) => !explicitMembershipAgentIds.has(agentId),
        )
        const mentionedAgents =
          candidateAgentIds.length === 0
            ? []
            : await tx
                .select({
                  id: agents.id,
                  computerId: agents.computerId,
                  deletedAt: computers.deletedAt,
                })
                .from(agents)
                .innerJoin(computers, eq(computers.id, agents.computerId))
                .where(and(inArray(agents.id, candidateAgentIds), isNull(agents.deletedAt)))
        const agentById = new Map(mentionedAgents.map((agent) => [agent.id, agent]))
        await assertAllowedTaskAgentIds(tx, {
          actor: accessActor,
          repoId: current.repoId,
          memberIds: [...current.agentIds, ...current.pausedAgentIds],
          agentIds: mentionedAgents.map((agent) => agent.id),
        })
        for (const agentId of mentions.agentIds) {
          if (explicitMembershipAgentIds.has(agentId)) continue
          const agent = agentById.get(agentId)
          if (!agent) continue
          if (current.agentIds.includes(agentId)) continue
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
      }

      // 显式指令中的新成员沿用成员变更的 Agent/Computer 合同校验
      if (requested.some((change) => change.action === 'assign_agent')) {
        const [repo] = await tx.select().from(repos).where(eq(repos.id, current.repoId)).limit(1)
        if (!repo) objectNotFound('repo', current.repoId)
        const assignIds = requested
          .filter((change) => change.action === 'assign_agent')
          .map((change) => change.agentId)
        const assignedAgents = await tx
          .select({ id: agents.id, computerId: agents.computerId, deletedAt: computers.deletedAt })
          .from(agents)
          .innerJoin(computers, eq(computers.id, agents.computerId))
          .where(and(inArray(agents.id, assignIds), isNull(agents.deletedAt)))
        const agentById = new Map(assignedAgents.map((agent) => [agent.id, agent]))
        await assertAllowedTaskAgentIds(tx, {
          actor: accessActor,
          repoId: current.repoId,
          memberIds: [...current.agentIds, ...current.pausedAgentIds],
          agentIds: assignedAgents.map((agent) => agent.id),
        })
        for (const change of requested) {
          if (change.action !== 'assign_agent') continue
          const agent = agentById.get(change.agentId)
          if (!agent) objectNotFound('agent', change.agentId)
          if (agent.deletedAt !== null)
            throw new RpcError('ComputerDeleted', 'Computer is deleted', {
              computerId: agent.computerId,
            })
          if (repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
            throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
              repoId: repo.id,
              repoComputerId: repo.computerId,
              agentId: change.agentId,
              agentComputerId: agent.computerId,
            })
        }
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
          membershipChanged = true
          memberChanges = planned.changes
          memberTask = planned.task
        }
      }

      const mentionedUserIds = await activeUserIdsInOrder(tx, mentions.userIds)
      const ownerCandidateUserId = mentionedUserIds[0]
      if (
        current.status === 'open' &&
        current.ownerUserId === null &&
        ownerCandidateUserId !== undefined &&
        (await isRepoOwnerCandidate(tx, Number(current.repoId), ownerCandidateUserId))
      ) {
        await tx
          .update(tasks)
          .set({ ownerUserId: ownerCandidateUserId })
          .where(eq(tasks.id, input.taskId))
      }
      const refreshedRoot = (await lockTaskRows(tx, [input.taskId]))[0] ?? current
      const pureAgentOps =
        !input.workflowAction && !input.content.trim() && input.agentChanges !== undefined
      const agentUpdate =
        memberChanges && memberTask ? { changes: memberChanges, task: memberTask } : undefined
      // 纯成员指令且无实际变化（no-op）时不写任何事件，eventId 保持 undefined
      let eventId: number | undefined
      let childEventParentTaskId: number | null = null
      if (input.workflowAction) {
        const applied = await applyWorkflow(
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
          agentUpdate,
        )
        eventId = applied.eventId
        childEventParentTaskId = applied.childEventParentTaskId
      } else if (!(pureAgentOps && !agentUpdate)) {
        eventId = await recordTaskEvent(
          tx,
          isReaction
            ? {
                taskId: input.taskId,
                type: 'reaction',
                content: input.content,
                author,
                reactionToEventId: input.reactionToEventId!,
              }
            : {
                taskId: input.taskId,
                type: 'comment',
                content: input.content,
                author,
                ...(agentUpdate ? { agentUpdate } : {}),
              },
          changes,
        )
      }

      if (eventId !== undefined) {
        for (const userId of mentionedUserIds) {
          await recordDirectMention(tx, userId, input.taskId, eventId)
        }
      }
      const wakeTaskIds = new Set<number>()
      // child_event 落在父任务流；recordTaskEvent 只 ensure 会话不入队，须提交后显式唤醒父 executor。
      if (childEventParentTaskId !== null) wakeTaskIds.add(childEventParentTaskId)
      for (const relatedTaskId of mentions.taskIds) {
        if (relatedTaskId === input.taskId || !taskById.has(relatedTaskId)) continue
        // @任务：跨库只在自己也能访问的库写反链（决策 7 / Boss 211022）。
        if (!(await canUseRepo(tx, accessActor, Number(taskById.get(relatedTaskId)!.repoId))))
          continue
        for (const [taskId, otherTaskId] of [
          [input.taskId, relatedTaskId],
          [relatedTaskId, input.taskId],
        ] as Array<[number, number]>) {
          const task = (await lockTaskRows(tx, [taskId]))[0]
          if (!task) objectNotFound('task', taskId)
          if (!task.relatedIds.includes(otherTaskId))
            await recordTaskEvent(
              tx,
              {
                taskId,
                type: 'tasks_linked',
                relatedTaskId: otherTaskId,
                author,
              },
              changes,
            )
          wakeTaskIds.add(taskId)
        }
      }
      return {
        // 纯操作 no-op（eventId 可为 undefined）在响应构造处先行返回，0 不会被使用
        eventId: eventId ?? 0,
        membershipChanged,
        wakeTaskIds: [...wakeTaskIds],
        pureAgentOps,
      }
    },
  )
  if (result.membershipChanged) ctx.deps.coordinator.enqueueTask(input.taskId)
  else ctx.deps.coordinator.wakeTask(input.taskId)
  for (const taskId of result.wakeTaskIds)
    if (taskId !== input.taskId) ctx.deps.coordinator.wakeTask(taskId)

  if (result.pureAgentOps && result.eventId === 0) return {}
  return commentRow(ctx.deps.db.orm, result.eventId, true)
}

export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
}
