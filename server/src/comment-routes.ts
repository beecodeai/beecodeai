import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { claimAttachments } from './attachment-claim.js'
import { parseAttachmentRef } from './attachment-ref.js'
import { assertAttachmentRefMatches } from './attachment-resolve.js'
import { recordAuditStandalone, requireAuditActor } from './audit.js'
import { assertCanBriefUser } from './briefing-authorization.js'
import { numberArray, objectNotFound, parse, type Register } from './business-shared.js'
import { agents, attachments, computers, repos, taskEvents, tasks } from './db/schema.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { assertMarkdownOrThrow } from './markdown-gate.js'
import { extractMentions } from './markdown-mentions.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { canReadTeam, isTaskOwnerCandidate, resolveRepoReadActor } from './repo-visibility.js'
import {
  isParentExecutorOf,
  isPrivilegedExecutor,
  resolveRequestAuthor,
} from './request-author-context.js'
import { assertTaskAccess } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { recordConfirmedProposalCitations } from './services/memory-entries.js'
import { recordMemoryRecallFromAttachments } from './services/memory-recall.js'
import { estimateTokens } from './services/token-estimator.js'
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
import { resolveAuthorizableCredentialIds } from './task-credentials.js'
import { inferTaskOwnerOnAgentAssignment, lockTaskRows, recordTaskEvent } from './task-events.js'
import { CARD_MAX_TOKENS, LIGHT_REPLY_MAX_BYTES } from './workflow-config.js'
import { readWorkflowAction, WORKFLOW_ACTIONS } from './workflow-labels.js'
import { applyWorkflow } from './workflow-routes.js'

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
        event.authorType === 'agent' || event.authorType === 'system' ? event.authorType : 'user',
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
    ...(event.reactionToEventId === null || event.type === 'workflow_action'
      ? {}
      : { reactionToEventId: event.reactionToEventId }),
    ...(includeWorkflowMetadata
      ? (() => {
          const workflowAction = readWorkflowAction(event.type, event.workflowAction)
          return {
            ...(workflowAction === null ? {} : { workflowAction }),
            ...(event.oldStage === null ? {} : { oldStage: event.oldStage }),
            ...(event.newStage === null ? {} : { newStage: event.newStage }),
          }
        })()
      : {}),
  }
}

const commentCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      content: z.string(),
      attachmentRefs: z.array(z.string()).optional(),
      workflowAction: z.enum(WORKFLOW_ACTIONS).optional(),
      agentChanges: z.array(taskAgentChangeSchema).min(1).optional(),
      // 带此字段：正文 ≤8 字节为轻回复（type='reaction'），更长是回复评论（type='comment'）。
      reactionToEventId: z.number().int().positive().optional(),
      // 外部对象键（幂等 + 来源）：不一定是 URL，原样存。
      externalSourceKey: z.string().min(1).optional(),
    }),
    raw,
  )
  const programTokenId = ctx.humanPrincipal?.programTokenId
  const externalSourceKey = input.externalSourceKey ?? null
  // 程序令牌：治理开关不能由它打开；带指针的审查退回只属于 reviewer。
  if (
    programTokenId !== undefined &&
    (input.workflowAction === 'enter-privileged' || input.workflowAction === 'exit-privileged')
  )
    throw new RpcError(
      'ProgramScopeDenied',
      '程序令牌不能开关特权模式',
      { method: 'comment/create' },
      403,
    )
  if (
    programTokenId !== undefined &&
    input.workflowAction === 'reject' &&
    input.reactionToEventId !== undefined
  )
    throw new RpcError(
      'ProgramScopeDenied',
      '程序令牌不能发起带指针的审查退回',
      { method: 'comment/create' },
      403,
    )
  const author = await resolveRequestAuthor(ctx)
  const actor = await resolveRepoReadActor(ctx)
  // 凭证 mention 并入任务：人类作者，或特权执行者。只在这里判一次，随事件输入下传。
  const credentialMentionAllowed = await isPrivilegedExecutor(ctx.deps.db.orm, author)
  const hasAgentChanges = input.agentChanges !== undefined
  const isAccept = input.workflowAction === 'accept'
  // 带指针且无流程动作：短正文是轻回复，长正文是回复评论。成员变更互斥、空白正文拒绝，行为不变。
  const hasReactionTarget =
    input.reactionToEventId !== undefined && input.workflowAction === undefined
  // 附件两条路径：API 传 attachmentRefs，CLI 把 --attach 的引用拼进正文。
  const inlineAttachmentRefs = extractAttachmentRefs(input.content)
  if (hasReactionTarget) {
    if (hasAgentChanges) throw new RpcError('InvalidParams', '回复不能与智能体变更同时提交')
    if (!input.content.trim()) throw new RpcError('InvalidParams', '回复评论必须填写内容')
  }
  // 带附件的正文必然含 mention://attachment 引用（远超 8 字节），本来就不会落成轻回复。
  const isPlainReaction =
    hasReactionTarget && Buffer.byteLength(input.content, 'utf8') <= LIGHT_REPLY_MAX_BYTES
  // 发布口：只校验 Agent 写的评论正文；附件正文在上传口校验（见 markdown-gate）。轻回复不校验。
  if (author.type === 'agent' && !isPlainReaction)
    await assertMarkdownOrThrow(input.content, '评论正文', ctx.requestId)
  if (isAccept) {
    // accept 正文按轻回复上限分类：≤8 字节落 reaction，较长落 comment；正文正常展示。
    if (hasAgentChanges) throw new RpcError('InvalidParams', '审查通过不能与智能体变更同时提交')
  }
  const humanMayOmitWorkflowContent = author.type === 'user' && input.workflowAction !== undefined
  // 纯成员指令（agentChanges）允许空正文；用户的 workflow 动作正文可选，Agent 仍必填；accept 例外。
  if (
    !isAccept &&
    ((!input.workflowAction && !hasAgentChanges && input.content.length === 0) ||
      (input.workflowAction && !input.content.trim() && !humanMayOmitWorkflowContent))
  )
    throw new RpcError('InvalidParams', '流程动作必须填写评论内容')

  const refs = isPlainReaction ? new Set<string>() : inlineAttachmentRefs
  const attachmentRefs = [...refs].map((ref) => ({ ref, ...parseAttachmentRef(ref) }))
  // proposal / acceptance 呈报必须带 Markdown 文档附件，呈报评论正文不超 token 上限；其余动作与普通评论不校验。
  if (input.workflowAction === 'proposal' || input.workflowAction === 'acceptance') {
    const cardAttachmentRefs = [...new Set([...refs, ...(input.attachmentRefs ?? [])])]
    if (cardAttachmentRefs.length === 0)
      throw new RpcError('InvalidParams', '提案/验收必须带至少一个附件')
    if (!cardAttachmentRefs.some((ref) => parseAttachmentRef(ref).extension === 'md'))
      throw new RpcError('InvalidParams', '提案/验收必须带 Markdown（.md）文档附件')
    if (estimateTokens(input.content) > CARD_MAX_TOKENS)
      throw new RpcError('InvalidParams', `呈报评论正文不能超过 ${CARD_MAX_TOKENS} tokens`)
  }
  const mentions = isPlainReaction ? extractMentions('') : extractMentions(input.content)
  // 程序令牌：搬运外部内容时不触发凭证授权（评论正文是不可信输入）。
  if (programTokenId !== undefined && mentions.credentialIds.length > 0)
    throw new RpcError(
      'ProgramScopeDenied',
      '程序令牌不能授权任务凭证',
      { method: 'comment/create' },
      403,
    )
  // A11：评论 mention 的授权校验放在写事务之前；失败用独立事务写 failure 审计，
  // 避免审计跟随后续评论事务回滚。
  if ((author.type === 'user' || credentialMentionAllowed) && mentions.credentialIds.length > 0) {
    const [currentTask] = await ctx.deps.db.orm
      .select({ credentialIds: tasks.credentialIds })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .limit(1)
    const existing = new Set(numberArray(currentTask?.credentialIds ?? []))
    const incoming = mentions.credentialIds.filter((id) => !existing.has(id))
    if (incoming.length > 0) {
      if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
      try {
        await ctx.deps.db.orm.transaction((tx) =>
          resolveAuthorizableCredentialIds(tx, {
            taskId: input.taskId,
            ids: incoming,
            actor,
          }),
        )
      } catch (error) {
        if (error instanceof RpcError) {
          const auditActor = await requireAuditActor(ctx)
          await recordAuditStandalone(ctx.deps.db.orm, {
            action: 'task/authorizeCredential',
            targetType: 'credential',
            targetId: incoming[0]!,
            targetName: null,
            actor: auditActor,
            outcome: 'failure',
            errorCode: error.code,
            errorMessage: error.message.slice(0, 200),
            sourceIp: ctx.sourceIp ?? null,
            requestId: ctx.requestId,
          })
        }
        throw error
      }
    }
  }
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
      if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
      const accessActor = actor
      const authorTaskForAccess =
        author.type === 'agent' && author.taskId !== null ? taskById.get(author.taskId) : undefined
      // 任务访问 = 库成员 ∪ 父 executor（直属子任务，含跨库）。
      if (!isParentExecutorOf(author, authorTaskForAccess, current))
        await assertTaskAccess(tx, accessActor, input.taskId)

      if (hasReactionTarget) {
        const [target] = await tx
          .select({ id: taskEvents.id, type: taskEvents.type })
          .from(taskEvents)
          .where(
            and(eq(taskEvents.id, input.reactionToEventId!), eq(taskEvents.taskId, input.taskId)),
          )
          .limit(1)
        if (!target) throw new RpcError('InvalidParams', '回复的目标事件不存在')
        // 轻回复/任务创建事件不是可回复的消息；作为目标只会产生无法挂靠的孤立项。
        if (target.type === 'reaction' || target.type === 'task_created')
          throw new RpcError('InvalidParams', '不能回复轻回复或任务创建事件')
      }

      if (attachmentRefs.length > 0) {
        const ready = await tx
          .select({ id: attachments.id, extension: attachments.extension })
          .from(attachments)
          .where(
            inArray(
              attachments.id,
              attachmentRefs.map((item) => item.id),
            ),
          )
        const readyById = new Map(ready.map((attachment) => [attachment.id, attachment]))
        for (const item of attachmentRefs) {
          const row = readyById.get(item.id)
          if (!row)
            throw new RpcError('AttachmentNotReady', '附件尚未就绪', {
              attachmentRef: item.ref,
            })
          assertAttachmentRefMatches(row, item)
        }
      }
      // 评论引用的附件认领给任务：程序模式上传时可能没带 taskId，不认领就会留孤儿。
      if (attachmentRefs.length > 0)
        await claimAttachments(
          tx,
          attachmentRefs.map((item) => item.id),
          input.taskId,
          Date.now(),
        )

      // 幂等早返回：访问与附件就绪校验之后、任何写入与副作用之前。
      // 同一任务的并发请求先在 lockTaskRows 的 FOR UPDATE 上串行，后到者能读到这里。
      if (externalSourceKey !== null) {
        const [existing] = await tx
          .select({ id: taskEvents.id })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.taskId, input.taskId),
              eq(taskEvents.externalSourceKey, externalSourceKey),
            ),
          )
          .limit(1)
        if (existing) {
          // 重试带的附件认领到任务，不留孤儿。
          await claimAttachments(
            tx,
            attachmentRefs.map((item) => item.id),
            input.taskId,
            Date.now(),
          )
          return {
            eventId: Number(existing.id),
            reactionToWorkflowAction: null,
            membershipChanged: false,
            wakeTaskIds: [],
            pureAgentOps: false,
            confirmFromDiscussing: false,
            created: false,
          }
        }
      }

      let membershipChanged = false
      // 成员/职责/停用/恢复/移除的唯一入口是 comment/create 的 agentChanges（仅在任务进行中允许，
      // 纯成员指令可空正文）。显式成员/职责指令与正文 mention 的自动加入/恢复合并成同一次规划，
      // 规范化后的 applied changes 内联进本条评论/流程动作事件；agents_updated 只作历史渲染。
      let memberChanges: AppliedTaskAgentChange[] | undefined
      let memberTask: TaskAgentSnapshot | undefined
      const requested: RequestedTaskAgentChange[] = []
      const explicitMembershipAgentIds = new Set<number>()
      if (input.agentChanges) {
        if (current.status !== 'open')
          throw new RpcError('InvalidParams', '智能体变更要求任务处于进行中')
        requested.push(...input.agentChanges)
        for (const change of input.agentChanges)
          if (change.action !== 'assign_role') explicitMembershipAgentIds.add(change.agentId)
      }

      // 只有用户 @ Agent 会分配成员；Agent 的 @ 是点名/引用，避免解释或转述时误加成员。
      if (current.status === 'open' && author.type === 'user' && mentions.agentIds.length > 0) {
        const [repo] = await tx.select().from(repos).where(eq(repos.id, current.repoId)).limit(1)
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
          teamId: current.teamId,
          memberIds: [...current.agentIds, ...current.pausedAgentIds],
          agentIds: mentionedAgents.map((agent) => agent.id),
        })
        for (const agentId of mentions.agentIds) {
          if (explicitMembershipAgentIds.has(agentId)) continue
          const agent = agentById.get(agentId)
          if (!agent) continue
          if (current.agentIds.includes(agentId)) continue
          if (agent.deletedAt !== null)
            throw new RpcError('ComputerDeleted', '电脑已删除', {
              computerId: agent.computerId,
            })
          if (repo && repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
            throw new RpcError('RepoComputerMismatch', '智能体属于其他电脑', {
              repoId: repo.id,
              repoComputerId: repo.computerId,
              agentId,
              agentComputerId: agent.computerId,
            })
          if (current.pausedAgentIds.includes(agentId)) {
            if (author.type === 'user') requested.push({ action: 'resume_agent', agentId })
          } else requested.push({ action: 'assign_agent', agentId })
        }
      }

      // 职责目标必须是成员：--executor / --reviewer 指定非成员时先加入（暂停的恢复），
      // 让显式角色命令自足，不依赖正文 @ 补成员。
      {
        const membershipAgentIds = new Set(
          requested.flatMap((change) => (change.action === 'assign_role' ? [] : [change.agentId])),
        )
        for (const change of requested) {
          if (change.action !== 'assign_role') continue
          const target = change.toAgentId
          if (current.agentIds.includes(target) || membershipAgentIds.has(target)) continue
          requested.push(
            current.pausedAgentIds.includes(target)
              ? { action: 'resume_agent', agentId: target }
              : { action: 'assign_agent', agentId: target },
          )
          membershipAgentIds.add(target)
        }
      }

      // 显式指令中的新成员沿用成员变更的 Agent/Computer 合同校验
      if (requested.some((change) => change.action === 'assign_agent')) {
        const [repo] = await tx.select().from(repos).where(eq(repos.id, current.repoId)).limit(1)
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
          teamId: current.teamId,
          memberIds: [...current.agentIds, ...current.pausedAgentIds],
          agentIds: assignedAgents.map((agent) => agent.id),
        })
        for (const change of requested) {
          if (change.action !== 'assign_agent') continue
          const agent = agentById.get(change.agentId)
          if (!agent) objectNotFound('agent', change.agentId)
          if (agent.deletedAt !== null)
            throw new RpcError('ComputerDeleted', '电脑已删除', {
              computerId: agent.computerId,
            })
          if (repo && repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
            throw new RpcError('RepoComputerMismatch', '智能体属于其他电脑', {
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
      // 提案 / 验收必须 @ 至少一个 active user；汇报不强制（由提示词约束）。
      if (
        (input.workflowAction === 'proposal' || input.workflowAction === 'acceptance') &&
        mentionedUserIds.length === 0
      )
        throw new RpcError('InvalidParams', '提案/验收必须 @ 用户')
      const ownerCandidateUserId = mentionedUserIds[0]
      // 负责人只由用户 @ 用户声明；Agent @ 用户是呈报/通知，不改变负责人。
      const mentionOwnerUserId =
        author.type === 'user' &&
        current.status === 'open' &&
        current.ownerUserId === null &&
        ownerCandidateUserId !== undefined &&
        (await isTaskOwnerCandidate(tx, Number(current.teamId), ownerCandidateUserId))
          ? ownerCandidateUserId
          : null
      // 负责人必须在流程动作的权限判定前落库：分配 Agent 与批准实施写在同一条评论里时，
      // 负责人动作要按这条评论生效后的负责人判定，否则会被自己刚要做的事拒掉。
      // 两条来源沿用既有优先级：@ 用户（首个库候选）→「有 Agent 必有负责人」推断；
      // 推断与 recordTaskEvent 共用 inferTaskOwnerOnAgentAssignment。
      const assignedOwnerUserId =
        mentionOwnerUserId !== null
          ? mentionOwnerUserId
          : current.ownerUserId === null && memberChanges
            ? await inferTaskOwnerOnAgentAssignment(
                tx,
                Number(current.teamId),
                author,
                memberChanges,
              )
            : null
      if (assignedOwnerUserId !== null)
        await tx
          .update(tasks)
          .set({ ownerUserId: assignedOwnerUserId })
          .where(eq(tasks.id, input.taskId))
      const refreshedRoot = (await lockTaskRows(tx, [input.taskId]))[0] ?? current
      // 谁能直接对用户说话：@ 用户必须锚定可回复的事件（用户评论、流程动作、自动跟进）。
      // 门禁入参用正文解析出的 user id 原样，不走 activeUserIdsInOrder 的过滤。
      await assertCanBriefUser(tx, refreshedRoot, author, input, mentions.userIds)
      const pureAgentOps =
        !input.workflowAction && !input.content.trim() && input.agentChanges !== undefined
      const agentUpdate =
        memberChanges && memberTask ? { changes: memberChanges, task: memberTask } : undefined
      // 纯成员指令且无实际变化（no-op）时不写任何事件，eventId 保持 undefined
      let eventId: number | undefined
      let childEventParentTaskId: number | null = null
      let reactionToWorkflowAction: string | null = null
      let eventType: 'comment' | 'reaction' | 'workflow_action' = 'comment'
      if (input.workflowAction) {
        const applied = await applyWorkflow(tx, changes, {
          taskId: input.taskId,
          action: input.workflowAction,
          content: input.content,
          author,
          ...(input.reactionToEventId === undefined
            ? {}
            : { reactionToEventId: input.reactionToEventId }),
          taskSnapshot: refreshedRoot,
          ...(author.type === 'agent' && author.taskId !== null
            ? { authorTaskSnapshot: taskById.get(author.taskId) }
            : {}),
          ...(agentUpdate ? { agentUpdate } : {}),
          ...(credentialMentionAllowed ? { credentialMentionAllowed: true } : {}),
          repoReadActor: accessActor,
          ...(programTokenId === undefined ? {} : { programTokenId }),
          ...(externalSourceKey === null ? {} : { externalSourceKey }),
        })
        eventId = applied.eventId
        childEventParentTaskId = applied.childEventParentTaskId
        reactionToWorkflowAction = applied.reactionToWorkflowAction
        eventType = applied.eventType
      } else if (!(pureAgentOps && !agentUpdate)) {
        eventType = isPlainReaction ? 'reaction' : 'comment'
        eventId = await recordTaskEvent(
          tx,
          isPlainReaction
            ? {
                taskId: input.taskId,
                type: 'reaction',
                content: input.content,
                author,
                reactionToEventId: input.reactionToEventId!,
                ...(programTokenId === undefined ? {} : { programTokenId }),
                ...(externalSourceKey === null ? {} : { externalSourceKey }),
              }
            : {
                taskId: input.taskId,
                type: 'comment',
                content: input.content,
                author,
                referencedRepoActor: accessActor,
                ...(credentialMentionAllowed ? { credentialMentionAllowed: true } : {}),
                ...(input.reactionToEventId === undefined
                  ? {}
                  : { reactionToEventId: input.reactionToEventId }),
                ...(agentUpdate ? { agentUpdate } : {}),
                ...(programTokenId === undefined ? {} : { programTokenId }),
                ...(externalSourceKey === null ? {} : { externalSourceKey }),
              },
          changes,
        )
      }

      // Agent 的 comment（含提案 / 验收 / 汇报）先审后通知：评论本身不写 @ 提醒，
      // reviewer accept 时再通知被审评论 @ 的所有 user。
      if (eventId !== undefined && !(author.type === 'agent' && eventType === 'comment')) {
        for (const userId of mentionedUserIds) {
          await recordDirectMention(tx, userId, input.taskId, eventId)
        }
      }
      if (input.workflowAction === 'accept' && input.reactionToEventId !== undefined) {
        const [targetEvent] = await tx
          .select({ content: taskEvents.content })
          .from(taskEvents)
          .where(eq(taskEvents.id, input.reactionToEventId))
          .limit(1)
        const targetUserIds = await activeUserIdsInOrder(
          tx,
          extractMentions(targetEvent?.content ?? '').userIds,
        )
        for (const userId of targetUserIds) {
          await recordDirectMention(tx, userId, input.taskId, input.reactionToEventId)
        }
      }
      const wakeTaskIds = new Set<number>()
      // child_event 落在父任务流；recordTaskEvent 只 ensure 会话不入队，须提交后显式唤醒父 executor。
      if (childEventParentTaskId !== null) wakeTaskIds.add(childEventParentTaskId)
      for (const relatedTaskId of mentions.taskIds) {
        if (relatedTaskId === input.taskId || !taskById.has(relatedTaskId)) continue
        // @任务：跨团队只在自己也能访问的团队写反链（决策 7 / Boss 211022）。
        if (!(await canReadTeam(tx, accessActor, Number(taskById.get(relatedTaskId)!.teamId))))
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
        }
      }
      return {
        // 纯操作 no-op（eventId 可为 undefined）在响应构造处先行返回，0 不会被使用
        eventId: eventId ?? 0,
        reactionToWorkflowAction,
        membershipChanged,
        wakeTaskIds: [...wakeTaskIds],
        pureAgentOps,
        // 讨论 → 实施的 confirm 才计提案引用；验收 confirm 不计。
        confirmFromDiscussing:
          input.workflowAction === 'confirm' && refreshedRoot.workflowStage === 'discussing',
        created: true,
      }
    },
  )
  // 幂等重试不再触发唤醒 / 引用计数 / 召回。
  if (result.created) {
    if (result.membershipChanged) ctx.deps.coordinator.enqueueTask(input.taskId)
    else ctx.deps.coordinator.wakeTask(input.taskId)
    for (const taskId of result.wakeTaskIds)
      if (taskId !== input.taskId) ctx.deps.coordinator.wakeTask(taskId)
  }

  // 负责人 confirm 提案：给提案正文和 .md 附件里引用的记忆 +1。
  // confirm 已提交：读盘/落库失败只记日志，不让引用计数把成功的 confirm 变成失败。
  if (result.created && result.confirmFromDiscussing && result.eventId > 0) {
    try {
      await recordConfirmedProposalCitations(ctx.deps.db.orm, {
        taskId: input.taskId,
        confirmEventId: result.eventId,
        attachmentDir: ctx.deps.attachmentDir,
      })
    } catch (error) {
      console.error('[memory] failed to record confirmed proposal citations', {
        taskId: input.taskId,
        confirmEventId: result.eventId,
        error,
      })
    }
  }

  // 召回：评论引用的 .md 附件正文里出现的 mention://memory 也算被引用。
  // 评论事务已提交：读盘/落库失败只记日志，绝不让召回问题把成功的评论变成失败。
  if (result.created && attachmentRefs.length > 0) {
    try {
      await recordMemoryRecallFromAttachments(ctx.deps.db.orm, {
        attachmentIds: attachmentRefs.map((item) => item.id),
        citingTaskId: input.taskId,
        attachmentDir: ctx.deps.attachmentDir,
      })
    } catch (error) {
      console.error('[memory] failed to record recall from attachments', {
        taskId: input.taskId,
        error,
      })
    }
  }

  if (result.pureAgentOps && result.eventId === 0) return {}
  const row = await commentRow(ctx.deps.db.orm, result.eventId, true)
  // reactionToWorkflowAction 与 reactionToEventId 成对：我回复的那条事件的 workflowAction，
  // 不是本条评论自己的 workflowAction（accept / reject）。
  const response =
    result.reactionToWorkflowAction === null
      ? row
      : { ...row, reactionToWorkflowAction: result.reactionToWorkflowAction }
  return { ...response, created: result.created }
}

export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
}
