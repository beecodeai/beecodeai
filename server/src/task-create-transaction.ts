import { and, eq, inArray, isNull } from 'drizzle-orm'
import { assertActiveAgentIds } from './active-agents.js'
import { assertOrphanAttachmentReadable } from './attachment-access.js'
import { claimAttachments } from './attachment-claim.js'
import { assertAttachmentRefMatches } from './attachment-resolve.js'
import { objectNotFound } from './business-shared.js'
import {
  attachments,
  credentials,
  repos,
  taskEvents as taskEventsTable,
  tasks,
  teams,
} from './db/schema.js'
import { type ExtractedMentions, extractMentions } from './markdown-mentions.js'
import {
  assertRecurringAgentSelection,
  assertSchedule,
  assertTimeZone,
  recurringCursor,
  successorRecurringAgentIds,
} from './recurrence.js'
import {
  canReadTeam,
  isTaskOwnerCandidate,
  type RepoReadActor,
  resolveReferencedRepoIds,
  type resolveRepoReadActor,
} from './repo-visibility.js'
import { RpcError } from './rpc.js'
import {
  type PlannedAgentUpdate,
  planAgentChanges,
  type RequestedTaskAgentChange,
} from './task-agent-changes.js'
import { activeUserIdsInOrder, assertAllowedTaskAgentIds } from './task-collaboration.js'
import { resolveAuthorizableCredentialIds } from './task-credentials.js'
import { type Author, lockTaskRows, type TaskTransaction } from './task-events.js'
import { requiredTask } from './task-route-shared.js'

/** task/create 事务的入参：RPC 层在事务前算好的值 + 解析后的请求字段。 */
export interface TaskCreatePlan {
  input: {
    replaceTaskId?: number | undefined
    repoId?: number | undefined
    teamId?: number | undefined
    agentChanges?: RequestedTaskAgentChange[] | undefined
    recurringAgentIds?: number[] | undefined
    title?: string | undefined
    description?: string | undefined
    parentTaskId?: number | null | undefined
  }
  author: Author
  actor: RepoReadActor | null
  actorUserId: number | null
  at: number
  mentions: ExtractedMentions
  attachmentRefs: Array<{ ref: string; id: number; extension: string }>
  attachmentIds: number[]
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  timezone: string | undefined
  sourceEventId: number | null
  externalSourceKey: string | null
  programTokenId: number | undefined
}

/** 事务前半的结果：created=false 表示并发同 key 幂等命中，直接返回给调用方。 */
export type TaskCreatePrepared =
  | { task: typeof tasks.$inferSelect; created: false }
  | {
      task: typeof tasks.$inferSelect
      created: true
      replaceTarget: typeof tasks.$inferSelect | null
      mentionedUserIds: number[]
    }

export async function createTaskInTransaction(
  tx: TaskTransaction,
  plan: TaskCreatePlan,
): Promise<TaskCreatePrepared> {
  const {
    author,
    actor,
    actorUserId,
    at,
    mentions,
    attachmentRefs,
    attachmentIds,
    isRecurring,
    recurrenceRule,
    dtstart,
    timezone,
    sourceEventId,
    externalSourceKey,
    input,
  } = plan
  // 替代：先读到被替代任务的仓库，按它的仓库做创建权限校验（与 task/update 的锁序一致：先库后任务）。
  const preview =
    input.replaceTaskId === undefined ? null : await requiredTask(tx, input.replaceTaskId)
  const repoId = preview ? Number(preview.repoId) : input.repoId
  if (repoId === undefined) throw new RpcError('InvalidParams', '创建任务必须提供 repoId')
  const placement = await resolveCreatePlacement(tx, actor, {
    repoId,
    ...(preview ? {} : { teamId: input.teamId }),
  })
  const teamId = placement.teamId
  // 幂等早返回：访问判定（resolveCreatePlacement 已校验团队/库可读）之后、任何写入之前。
  // 猜 repoId + key 拿不到别的团队的任务：不可读时上面已经 403/404。
  if (externalSourceKey !== null && input.replaceTaskId === undefined) {
    const [existing] = await tx
      .select()
      .from(tasks)
      .where(
        and(eq(tasks.repoId, placement.repoId), eq(tasks.externalSourceKey, externalSourceKey)),
      )
      .limit(1)
    if (existing) {
      // 重试带的附件认领到已有任务，不留孤儿。
      await claimAttachments(tx, attachmentIds, Number(existing.id), at)
      return { task: existing, created: false }
    }
  }
  // 被替代的任务和锚点任务一起按 id 序加锁，避免两个方向互相替代时锁序交错。
  const lockedTasks = await lockTaskRows(tx, [
    ...(input.replaceTaskId === undefined ? [] : [input.replaceTaskId]),
    ...(author.type === 'agent' ? [author.taskId] : []),
  ])
  const lockedById = new Map(lockedTasks.map((row) => [Number(row.id), row]))
  // 只有未关闭的重复任务可以被替代，否则会出现两条并行的重复任务。
  let replaceTarget: (typeof lockedTasks)[number] | null = null
  if (input.replaceTaskId !== undefined) {
    const locked = lockedById.get(input.replaceTaskId)
    if (!locked) objectNotFound('task', input.replaceTaskId)
    if (Number(locked.repoId) !== placement.repoId)
      throw new RpcError('InvalidParams', '任务代码库已变更，请重试')
    if (locked.status !== 'open' || !locked.isRecurring)
      throw new RpcError('InvalidParams', '只能替代未关闭的重复任务')
    replaceTarget = locked
  }
  // Agent 建任务必须锚定触发它的事件；负责人 = 事件 @ 的在岗成员，没 @ 则当前在岗 executor。
  if (author.type === 'agent') {
    if (sourceEventId === null)
      throw new RpcError('InvalidParams', 'Agent 创建任务必须锚定触发事件（--source-event）')
    const [sourceEvent] = await tx
      .select()
      .from(taskEventsTable)
      .where(eq(taskEventsTable.id, sourceEventId))
      .limit(1)
    if (!sourceEvent || Number(sourceEvent.taskId) !== author.taskId)
      throw new RpcError('TASK_SOURCE_EVENT_INVALID', '锚定事件不存在或不属于当前任务', {
        sourceEventId,
      })
    const authorTask = lockedById.get(author.taskId)
    if (!authorTask) objectNotFound('task', author.taskId)
    const mentioned = extractMentions(sourceEvent.content ?? '').agentIds
    const eligible =
      mentioned.length > 0
        ? mentioned.filter((agentId) => authorTask.agentIds.includes(agentId))
        : authorTask.executorAgentId !== null &&
            authorTask.agentIds.includes(authorTask.executorAgentId)
          ? [authorTask.executorAgentId]
          : []
    if (!eligible.includes(author.id))
      throw new RpcError(
        'TASK_CREATE_NOT_ALLOWED',
        '你不是该锚定事件指定的 Agent，不能创建任务。该 Agent 同样收到了这条事件，你不需要做什么。',
        {
          sourceEventId,
          eligible,
        },
      )
  }
  // 成员 / 角色：客户端结构化提交；创建只接受 assign_agent / assign_role。
  // 普通任务落成员（wakeTask 后规划会话）；重复任务只落 1—2 个角色的系列，成员保持空。
  const requestedChanges = [...(input.agentChanges ?? [])]
  if (
    requestedChanges.some(
      (change) => change.action !== 'assign_agent' && change.action !== 'assign_role',
    )
  )
    throw new RpcError('InvalidParams', '创建任务只支持 assign_agent / assign_role')
  if (author.type === 'user') {
    // 职责目标必须能成为成员：只传 assign_role 时补一条 assign_agent，和评论同一口径。
    const membership = new Set(
      requestedChanges.flatMap((change) =>
        change.action === 'assign_role' ? [] : [change.agentId],
      ),
    )
    for (const change of [...requestedChanges]) {
      if (change.action !== 'assign_role') continue
      if (membership.has(change.toAgentId)) continue
      requestedChanges.push({ action: 'assign_agent', agentId: change.toAgentId })
      membership.add(change.toAgentId)
    }
  }
  let planned: PlannedAgentUpdate | null = null
  if (requestedChanges.length > 0) {
    planned = planAgentChanges(
      { agentIds: [], pausedAgentIds: [], executorAgentId: null, reviewerAgentId: null },
      requestedChanges,
    )
    await assertActiveAgentIds(tx, planned.task.agentIds)
    await assertAllowedTaskAgentIds(tx, {
      actor,
      teamId,
      memberIds: [],
      agentIds: planned.task.agentIds,
    })
  }
  let memberColumns: {
    agentIds: number[]
    pausedAgentIds: number[]
    executorAgentId: number | null
    reviewerAgentId: number | null
  } | null = null
  let seriesColumns: number[] | null = null
  if (replaceTarget === null) {
    if (isRecurring) {
      const derived = planned
        ? [planned.task.executorAgentId, planned.task.reviewerAgentId].filter(
            (id): id is number => id !== null,
          )
        : (input.recurringAgentIds ?? [])
      const series = [...new Set(derived)]
      // Agent 作者可显式传系列；人类作者只来自这次描述 @ + 弹层角色。
      assertRecurringAgentSelection(series)
      await assertActiveAgentIds(tx, series)
      await assertAllowedTaskAgentIds(tx, {
        actor,
        teamId,
        memberIds: [],
        agentIds: series,
      })
      seriesColumns = series
    } else if (planned) {
      memberColumns = planned.task
    }
  }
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
  for (const item of attachmentRefs) {
    const attachment = byId.get(item.id)
    if (!attachment) objectNotFound('attachment', item.id)
    assertAttachmentRefMatches(attachment, item)
  }
  // 防冒领：孤儿附件首次认领必须是创建者或超管（已挂附件跳过，跨任务引用照旧）。
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  for (const attachment of claimed) assertOrphanAttachmentReadable(attachment, actor)
  const mentionedUserIds = await activeUserIdsInOrder(tx, mentions.userIds)
  const firstMentionUserId = mentionedUserIds[0]
  // 负责人创建时留空：描述 @ 了本库成员才写该成员，否则等首次引入 Agent 时推断。
  // 替代时沿用被替代任务的负责人，不按新描述的 @ 重推。
  // 负责人只由用户作者用 @ 用户声明；Agent 的描述 @ 用户是引用/通知，不设负责人。
  const derivedOwnerUserId =
    author.type === 'user' &&
    firstMentionUserId !== undefined &&
    (await isTaskOwnerCandidate(tx, teamId, firstMentionUserId))
      ? firstMentionUserId
      : null
  const ownerUserId = replaceTarget === null ? derivedOwnerUserId : replaceTarget.ownerUserId
  const createdByUserId = author.type === 'user' ? author.id : actorUserId
  // 创建时的凭证 = 团队 autoMaterialize ∪ 描述里 @ 的（仅人类作者；@ 即授权，增量）。
  // 没有显式 credentialIds 入参；Agent 创建后走 task/authorizeCredential。
  const autoCredentialIds = (
    await tx
      .select({ id: credentials.id })
      .from(credentials)
      .where(
        and(
          eq(credentials.teamId, teamId),
          eq(credentials.autoMaterialize, true),
          isNull(credentials.deletedAt),
        ),
      )
  ).map((row) => Number(row.id))
  const mentionedCredentialIds =
    author.type === 'user' && mentions.credentialIds.length > 0
      ? await resolveAuthorizableCredentialIds(tx, {
          taskId: null,
          ids: mentions.credentialIds,
          actor,
        })
      : []
  const credentialIds =
    replaceTarget === null
      ? [...new Set([...autoCredentialIds, ...mentionedCredentialIds])]
      : await liveCredentialIds(tx, replaceTarget.credentialIds)
  const title = input.title ?? replaceTarget?.title
  if (title === undefined) throw new RpcError('InvalidParams', '创建任务必须提供标题')
  const effectiveDescription = input.description ?? replaceTarget?.description ?? ''
  // 替代时描述省略就是沿用旧任务，引用的库也沿用旧值；给了新描述则按新描述的 mention 重算，
  // 避免把旧描述的引用带到新内容里。与链式继任复制旧值的口径一致；若一律重算，描述沿用旧任务时
  // 引用库会被静默清掉（跨团队替代时新操作者可能读不到旧描述引用的库）。
  let referencedRepoIds: number[]
  if (replaceTarget !== null && input.description === undefined) {
    referencedRepoIds = replaceTarget.referencedRepoIds
  } else {
    referencedRepoIds = await resolveReferencedRepoIds(tx, actor, mentions.repoIds)
  }
  if (replaceTarget === null) {
    if (timezone === undefined) throw new RpcError('InvalidParams', '创建任务必须提供 timezone')
    if (isRecurring) assertSchedule({ recurrenceRule, dtstart, timezone })
    else assertTimeZone(timezone)
  }
  // 替代时继承旧任务的调度配置；普通创建用入参算出来的值。
  const schedule =
    replaceTarget === null
      ? {
          isRecurring,
          recurrenceRule,
          dtstart,
          // 上面已保证非 replace 时 timezone 存在。
          timezone: timezone as string,
          recurringAgentIds: isRecurring ? (seriesColumns ?? []) : [],
          nextRunAt: recurringCursor({
            enabled: isRecurring,
            recurrenceRule,
            dtstart,
            timezone: timezone as string,
          }),
        }
      : (() => {
          // 默认智能体与关闭滚动同一口径：优先当前执行者、审查者。
          // 重复任务必须有默认智能体；旧任务没有（系列被清空、已暂停）时拒绝，
          // 避免建出 isRecurring 但 nextRunAt 为空、永不触发的任务。
          const series = successorRecurringAgentIds(replaceTarget)
          if (series.length === 0)
            throw new RpcError(
              'InvalidParams',
              '被替代任务没有默认智能体；先给它设置默认智能体，再替代',
            )
          return {
            isRecurring: true,
            recurrenceRule: replaceTarget.recurrenceRule,
            dtstart: replaceTarget.dtstart,
            timezone: replaceTarget.timezone,
            recurringAgentIds: series,
            nextRunAt: replaceTarget.nextRunAt,
          }
        })()
  const [created] = await tx
    .insert(tasks)
    .values({
      repoId: placement.repoId,
      teamId,
      ownerUserId,
      createdByUserId,
      title,
      description: effectiveDescription,
      parentTaskId: replaceTarget === null ? (input.parentTaskId ?? null) : null,
      sourceEventId: author.type === 'agent' ? sourceEventId : null,
      status: 'open',
      createdAt: at,
      updatedAt: at,
      ...schedule,
      ...(memberColumns ?? {}),
      relatedIds: replaceTarget === null ? [] : [replaceTarget.id],
      // 替代是系列延续：新任务继承被替代实例的系列标识。
      recurringSeriesId:
        replaceTarget === null
          ? null
          : (replaceTarget.recurringSeriesId ?? Number(replaceTarget.id)),
      credentialIds,
      referencedRepoIds,
      externalSourceKey,
    })
    // 并发同 key：唯一索引兜底，插入方拿到行，落败方回读已提交的那条（created:false）。
    .onConflictDoNothing()
    .returning()
  if (!created) {
    if (externalSourceKey === null) throw new Error('Task insert returned no row')
    const [existing] = await tx
      .select()
      .from(tasks)
      .where(
        and(eq(tasks.repoId, placement.repoId), eq(tasks.externalSourceKey, externalSourceKey)),
      )
      .limit(1)
    if (!existing) throw new Error('Task insert returned no row')
    await claimAttachments(tx, attachmentIds, Number(existing.id), at)
    return { task: existing, created: false }
  }
  return { task: created, created: true, replaceTarget, mentionedUserIds }
}

/** 替代时的凭证继承：只保留仍存在、且不是任务作用域的凭证（任务临时凭证随旧任务关闭清理）。 */
async function liveCredentialIds(tx: TaskTransaction, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return []
  const rows = await tx
    .select({ id: credentials.id })
    .from(credentials)
    .where(
      and(inArray(credentials.id, ids), isNull(credentials.deletedAt), isNull(credentials.taskId)),
    )
  return rows.map((row) => Number(row.id))
}

/**
 * 任务归属解析（创建）：repoId 必填，teamId 可省略、由库推导；
 * 显式 teamId 与库不一致 -> RepoNotInTeam。校验只在这里做一次。
 */
async function resolveCreatePlacement(
  tx: TaskTransaction,
  actor: Awaited<ReturnType<typeof resolveRepoReadActor>>,
  input: { teamId?: number | undefined; repoId: number },
): Promise<{ teamId: number; repoId: number }> {
  const [repo] = await tx
    .select()
    .from(repos)
    .where(eq(repos.id, input.repoId))
    .limit(1)
    .for('update')
  if (!repo || repo.deletedAt !== null) objectNotFound('repo', input.repoId)
  // 归档库不接新任务：界面已不列候选，这里兜住 CLI / Agent 直接调用。
  if (repo.archivedAt !== null)
    throw new RpcError('RepoArchived', '代码库已归档，不能新建任务；需要时先在代码库页恢复')
  if (repo.repoType === 'builtin_gitea' && repo.gitUrl === null)
    throw new RpcError(
      'InvalidParams',
      '代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理',
    )
  const teamId = input.teamId ?? Number(repo.teamId)
  if (Number(repo.teamId) !== teamId)
    throw new RpcError('RepoNotInTeam', '目标代码库不属于该任务团队')
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  // 不锁目标团队：上面已锁住要建任务的那个库，而团队只有在「没有未软删库」时才删得掉，
  // 库的删除 / 换团队又都要先拿库行锁——库锁在手期间团队必然删不掉。团队行锁在这里
  // 没有保护对象，留着只会与 team/removeMember（团队 → 任务）成环。
  const [team] = await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).limit(1)
  if (!team) throw new RpcError('InvalidParams', '团队不存在')
  if (!(await canReadTeam(tx, actor, teamId)))
    throw new RpcError('PermissionDenied', '你没有权限在该团队创建任务')
  return { teamId, repoId: Number(repo.id) }
}
