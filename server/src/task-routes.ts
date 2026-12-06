import {
  and,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import { assertActiveAgentIds } from './active-agents.js'
import { assertOrphanAttachmentReadable } from './attachment-access.js'
import { claimAttachments } from './attachment-claim.js'
import { parseAttachmentRef } from './attachment-ref.js'
import { assertAttachmentRefMatches } from './attachment-resolve.js'
import { recordAudit, requireAuditActor } from './audit.js'
import {
  IdSchema,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  stamp,
  taskListRow,
} from './business-shared.js'
import { recordTaskChange } from './committed-changes.js'
import { judgeCredentialAccess } from './credential-access.js'
import {
  attachments,
  credentials,
  repos,
  sessions,
  taskEvents as taskEventsTable,
  tasks,
  taskUserStates,
  teams,
  users,
} from './db/schema.js'
import { userDisplayNames } from './human-projection.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { assertMarkdownOrThrow } from './markdown-gate.js'
import { extractMentions } from './markdown-mentions.js'
import {
  DEFAULT_PAGE_SIZE,
  decodePageCursor,
  encodePageCursor,
  MAX_PAGE_SIZE,
} from './page-cursor.js'
import { isPrivilegedExecutorByTask, isPrivilegedExecutorTask } from './privileged-executor.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import {
  assertRecurringAgentSelection,
  assertSchedule,
  assertTimeZone,
  normalizeRecurrenceRule,
  recurringCursor,
  successorRecurringAgentIds,
} from './recurrence.js'
import {
  canReadTeam,
  isTaskOwnerCandidate,
  ownerAccessDeniedTaskIds,
  requireRepoReadActor,
  resolveReferencedRepoIds,
  resolveRepoReadActor,
  taskReadTarget,
  visibleTeamIds,
} from './repo-visibility.js'
import { isParentExecutorOf, resolveRequestAuthor } from './request-author-context.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
import { enqueueSearchRefresh } from './search/search-outbox.js'
import {
  type PlannedAgentUpdate,
  planAgentChanges,
  taskAgentChangeSchema,
} from './task-agent-changes.js'
import {
  activeUserIdsInOrder,
  assertAllowedTaskAgentIds,
  type TaskUserStateRow,
  taskStatePrincipal,
  taskUserPreferenceSnapshot,
  taskUserSnapshot,
  upsertTaskUserState,
  userStateFields,
} from './task-collaboration.js'
import { mergeCredentialIds, resolveAuthorizableCredentialIds } from './task-credentials.js'
import {
  lockTaskRows,
  recordTaskEvent,
  type TaskTransaction,
  taskCreatedContentRow,
  taskEventRow,
} from './task-events.js'
import { assertValidParentLink, openChildTasks } from './task-parent.js'
import { taskRepoNotDeleted } from './task-visibility.js'

type ServerDb = Parameters<RpcHandler>[0]['deps']['db']['orm']

async function loadTaskUserStates(
  db: ServerDb,
  userId: number | null,
  taskIds: number[],
): Promise<Map<number, TaskUserStateRow>> {
  const result = new Map<number, TaskUserStateRow>()
  if (userId === null || taskIds.length === 0) return result
  const rows = await db
    .select({
      taskId: taskUserStates.taskId,
      lastReadEventId: taskUserStates.lastReadEventId,
      lastReadEventAt: taskEventsTable.createdAt,
      pinnedAt: taskUserStates.pinnedAt,
      watching: taskUserStates.watching,
      lastMentionEventId: taskUserStates.lastMentionEventId,
    })
    .from(taskUserStates)
    .leftJoin(taskEventsTable, eq(taskEventsTable.id, taskUserStates.lastReadEventId))
    .where(and(eq(taskUserStates.userId, userId), inArray(taskUserStates.taskId, taskIds)))
  for (const row of rows) result.set(Number(row.taskId), row)
  return result
}

/** 偏好类写接口只写 per-user 状态，但软删库/团队的任务仍按「不存在」处理，与 task/get 一致。 */
async function assertTaskPreferenceTarget(db: ServerDb, taskId: number): Promise<void> {
  const target = await taskReadTarget(db, taskId)
  if (!target || target.repoDeleted || target.teamDeleted) objectNotFound('task', taskId)
}

async function requiredTask(tx: TaskTransaction, taskId: number) {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  if (!task) objectNotFound('task', taskId)
  return task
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
  const [team] = await tx
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.id, teamId))
    .limit(1)
    .for('update')
  if (!team) throw new RpcError('InvalidParams', '团队不存在')
  if (!(await canReadTeam(tx, actor, teamId)))
    throw new RpcError('PermissionDenied', '你没有权限在该团队创建任务')
  return { teamId, repoId: Number(repo.id) }
}

const taskCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      // repoId/title 在有 replaceTaskId 时可省略（取被替代的重复任务），否则必填；teamId 可省略（由库推导）。
      teamId: IdSchema.optional(),
      repoId: IdSchema.optional(),
      title: z.string().trim().min(1).optional(),
      // 用一个新任务替代这个未关闭的重复任务：新任务继承它的调度与协作配置。
      replaceTaskId: IdSchema.optional(),
      description: z.string().optional(),
      // 人类客户端把正文 @ 成员译成 assign_agent / assign_role；Agent 作者显式传。
      agentChanges: z.array(taskAgentChangeSchema).optional(),
      parentTaskId: z.number().int().positive().nullable().optional(),
      sourceEventId: IdSchema.optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      timezone: z.string().min(1).optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
      // 外部对象键（幂等 + 来源）：不一定是 URL，原样存。
      externalSourceKey: z.string().min(1).optional(),
    }),
    raw,
  )
  // 外部来源键只用于"新建"：替代重复任务不是外部对象的新建，语义冲突直接拒绝。
  if (input.replaceTaskId !== undefined && input.externalSourceKey !== undefined)
    throw new RpcError('InvalidParams', '替代重复任务时不能传 externalSourceKey')
  // 替代只接受标题、描述和触发事件：团队、代码库、父任务、重复规则、时区、默认智能体、
  // 成员/职责都由被替代任务决定。显式传了却不生效比报错更难排查，一律拒绝。
  if (
    input.replaceTaskId !== undefined &&
    (input.teamId !== undefined ||
      input.repoId !== undefined ||
      input.parentTaskId !== undefined ||
      input.isRecurring !== undefined ||
      input.recurrenceRule !== undefined ||
      input.dtstart !== undefined ||
      input.timezone !== undefined ||
      input.recurringAgentIds !== undefined ||
      (input.agentChanges?.length ?? 0) > 0)
  )
    throw new RpcError(
      'InvalidParams',
      '替代重复任务时只能改标题和描述；团队、代码库、父任务、重复规则、时区、默认智能体、成员或职责都不要传',
    )
  const programTokenId = ctx.humanPrincipal?.programTokenId
  const externalSourceKey = input.externalSourceKey ?? null
  const author = await resolveRequestAuthor(ctx)
  const actor = await resolveRepoReadActor(ctx)
  const actorUserId = actor?.userId ?? null
  const at = Date.now()
  const description = input.description ?? ''
  // 发布口：Agent 新建任务时校验描述正文；附件正文在上传口校验。
  if (author.type === 'agent' && description.length > 0)
    await assertMarkdownOrThrow(description, '任务描述', ctx.requestId)
  const mentions = extractMentions(description)
  const attachmentRefs = [...extractAttachmentRefs(description)]
    .map((ref) => ({ ref, ...parseAttachmentRef(ref) }))
    .sort((a, b) => a.id - b.id)
  const attachmentIds = attachmentRefs.map((item) => item.id)
  const isRecurring = input.isRecurring ?? false
  const recurrenceRule = isRecurring
    ? input.recurrenceRule == null
      ? null
      : normalizeRecurrenceRule(input.recurrenceRule)
    : null
  const dtstart = isRecurring ? (input.dtstart ?? null) : null
  // 所有 create 都必须由调用方给出时区；replace 继承源任务，不读入参。
  const timezone = input.timezone
  const sourceEventId = input.sourceEventId ?? null
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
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
    // 新建重复任务：系列 ID = 自身任务 ID（系列首实例）；替代路径已在插入时继承。
    if (replaceTarget === null && isRecurring) {
      const [withSeries] = await tx
        .update(tasks)
        .set({ recurringSeriesId: created.id })
        .where(eq(tasks.id, created.id))
        .returning()
      if (!withSeries) throw new Error('Task insert returned no row')
    }
    await assertValidParentLink(
      tx,
      actor,
      created.id,
      replaceTarget === null ? (input.parentTaskId ?? null) : null,
    )
    await enqueueSearchRefresh(tx, 'task', created.id, at)
    await claimAttachments(tx, attachmentIds, Number(created.id), at)
    const createdEventId = await recordTaskEvent(
      tx,
      {
        taskId: created.id,
        type: 'task_created',
        author,
        at,
        ...(programTokenId === undefined ? {} : { programTokenId }),
      },
      changes,
    )
    const watchingUserIds = new Set<number>(mentionedUserIds)
    if (createdByUserId !== null) watchingUserIds.add(createdByUserId)
    for (const userId of watchingUserIds) {
      await upsertTaskUserState(tx, userId, created.id, {
        watching: true,
        ...(mentionedUserIds.includes(userId) ? { lastMentionEventId: createdEventId } : {}),
      })
    }
    if (replaceTarget !== null) {
      // 旧任务只停止重复，保持 open，由使用者按正常流程关闭（不自动关闭、不判断是否有活跃运行）。
      const [stopped] = await tx
        .update(tasks)
        .set({
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          recurringAgentIds: [],
          nextRunAt: null,
          relatedIds: replaceTarget.relatedIds.includes(created.id)
            ? replaceTarget.relatedIds
            : [...replaceTarget.relatedIds, created.id],
          updatedAt: at,
        })
        .where(eq(tasks.id, replaceTarget.id))
        .returning()
      if (!stopped) throw new Error('TaskNotFound')
      recordTaskChange(changes, 'updated', stopped)
      // 置顶/关注带到新任务；读水位重置。
      const carriedStates = await tx
        .select()
        .from(taskUserStates)
        .where(
          and(
            eq(taskUserStates.taskId, replaceTarget.id),
            or(isNotNull(taskUserStates.pinnedAt), eq(taskUserStates.watching, true)),
          ),
        )
      for (const state of carriedStates)
        await upsertTaskUserState(tx, state.userId, created.id, {
          pinnedAt: state.pinnedAt,
          watching: state.watching,
        })
      // 旧任务置顶清掉、watching 保留：与链式继任关闭旧实例时同口径。
      await tx
        .update(taskUserStates)
        .set({ pinnedAt: null, updatedAt: at })
        .where(and(eq(taskUserStates.taskId, replaceTarget.id), isNotNull(taskUserStates.pinnedAt)))
      await recordTaskEvent(
        tx,
        {
          taskId: created.id,
          type: 'tasks_linked',
          relatedTaskId: replaceTarget.id,
          author: { type: 'system', id: null, taskId: null },
          at: at + 1,
        },
        changes,
      )
      await recordTaskEvent(
        tx,
        {
          taskId: replaceTarget.id,
          type: 'tasks_linked',
          relatedTaskId: created.id,
          author: { type: 'system', id: null, taskId: null },
          at: at + 2,
        },
        changes,
      )
    }
    return { task: (await lockTaskRows(tx, [created.id]))[0] ?? created, created: true }
  })
  if (task.created) ctx.deps.coordinator.wakeTask(task.task.id)
  return {
    ...(await taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task.task)),
    created: task.created,
  }
}

const taskMarkReadThrough: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, eventId: z.number().int().positive() }), raw)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  await assertTaskPreferenceTarget(ctx.deps.db.orm, input.taskId)
  const [task] = await ctx.deps.db.orm
    .select({ lastEventId: tasks.lastEventId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1)
  if (!task) objectNotFound('task', input.taskId)
  const [event] = await ctx.deps.db.orm
    .select({ id: taskEventsTable.id, createdAt: taskEventsTable.createdAt })
    .from(taskEventsTable)
    .where(and(eq(taskEventsTable.id, input.eventId), eq(taskEventsTable.taskId, input.taskId)))
    .limit(1)
  if (!event || input.eventId > (task.lastEventId ?? 0))
    throw new RpcError('InvalidParams', 'eventId 不属于该任务')
  const [row] = await ctx.deps.db.orm
    .insert(taskUserStates)
    .values({ userId, taskId: input.taskId, lastReadEventId: input.eventId, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: {
        lastReadEventId: sql`GREATEST(${taskUserStates.lastReadEventId}, ${input.eventId})`,
        updatedAt: Date.now(),
      },
    })
    .returning({ lastReadEventId: taskUserStates.lastReadEventId })
  const lastReadEventId = row?.lastReadEventId ?? input.eventId
  // GREATEST 可能保留了更早的并发读取结果；时间必须跟随最终胜出的那条水位。
  const lastReadEventAt =
    lastReadEventId === event.id
      ? event.createdAt
      : ((
          await ctx.deps.db.orm
            .select({ createdAt: taskEventsTable.createdAt })
            .from(taskEventsTable)
            .where(eq(taskEventsTable.id, lastReadEventId))
            .limit(1)
        )[0]?.createdAt ?? null)
  return { taskId: input.taskId, lastReadEventId, lastReadEventAt }
}

/** 任务详情读视图：task/get 与按系列定位共用，保证返回形状一致。 */
async function taskDetailView(ctx: HandlerCtx, task: typeof tasks.$inferSelect) {
  // 当前调用者是否是所在任务的特权执行者；daemon 侧据此决定是否放行特权动作（缺字段即拒绝）。
  const privilegedExecutor = ctx.agentPrincipal
    ? await isPrivilegedExecutorByTask(
        ctx.deps.db.orm,
        ctx.agentPrincipal.agentId,
        ctx.agentPrincipal.taskId,
      )
    : false
  const [parent] =
    task.parentTaskId === null
      ? []
      : await ctx.deps.db.orm
          .select({ title: tasks.title })
          .from(tasks)
          .where(and(eq(tasks.id, task.parentTaskId), taskRepoNotDeleted(ctx.deps.db.orm)))
          .limit(1)
  const [snapshot, childTasks] = await Promise.all([
    taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task),
    openChildTasks(ctx.deps.db.orm, Number(task.id)),
  ])
  const names = await userDisplayNames(ctx.deps, [task.ownerUserId, task.createdByUserId])
  return {
    ...snapshot,
    privilegedExecutor,
    parentTitle: parent?.title ?? null,
    childTasks,
    ownerDisplayName:
      task.ownerUserId === null ? null : (names.get(Number(task.ownerUserId)) ?? null),
    creatorDisplayName:
      task.createdByUserId === null ? null : (names.get(Number(task.createdByUserId)) ?? null),
  }
}

export const taskGet: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const [task] = await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!task) objectNotFound('task', input.id)
  return taskDetailView(ctx, task)
}

/**
 * 定位任务所属重复任务系列的最新实例（id 最大的实例）。
 * 系列里任意实例都可以作为入口：全体实例共享 recurringSeriesId，一次查询即可，
 * 不沿 relatedIds / 事件逐代追踪。
 */
export const taskLatestRecurringInstance: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const db = ctx.deps.db.orm
  const [anchor] = await db.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!anchor) objectNotFound('task', input.id)
  if (anchor.recurringSeriesId === null && !anchor.isRecurring && anchor.recurrenceRule === null)
    throw new RpcError('InvalidParams', '该任务不是重复任务实例')
  const seriesId = anchor.recurringSeriesId ?? Number(anchor.id)
  const [latest] = await db
    .select()
    .from(tasks)
    .where(or(eq(tasks.recurringSeriesId, seriesId), eq(tasks.id, seriesId)))
    .orderBy(desc(tasks.id))
    .limit(1)
  if (!latest) throw new Error('Recurring series has no instance')
  // 系列可能跨团队（历史实例换过库）：返回对象必须仍可读。
  await assertTaskAccess(db, await requireResourceActor(ctx), Number(latest.id))
  return taskDetailView(ctx, latest)
}

type TaskCredentialSource = 'auto' | 'team' | 'personal' | 'task'

/**
 * 任务凭证卡：只返回 tasks.credentialIds 中未删、且团队未删的凭证。
 * 归属/可用判定复用 judgeCredentialAccess；available=false 时 availableReason 给出原因。
 */
const taskGetCredentials: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const db = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const task = await assertTaskAccess(db, actor, input.id)
  const ids = [...new Set(numberArray(task.credentialIds))]
  if (ids.length === 0) return { items: [] }
  const rows = await db
    .select()
    .from(credentials)
    .where(and(inArray(credentials.id, ids), isNull(credentials.deletedAt)))
  if (rows.length === 0) return { items: [] }
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]))
  const teamIds = [
    ...new Set(
      rows
        .map((row) => (row.teamId === null ? null : Number(row.teamId)))
        .filter((id): id is number => id !== null),
    ),
  ]
  const personalOwnerIds = [
    ...new Set(
      rows
        .filter(
          (row) =>
            row.teamId === null &&
            row.taskId === null &&
            row.ownerUserId !== null &&
            row.ownerUserId !== undefined,
        )
        .map((row) => Number(row.ownerUserId)),
    ),
  ]
  const [teamRows, activeOwnerRows] = await Promise.all([
    teamIds.length
      ? db
          .select({ id: teams.id, name: teams.name, deletedAt: teams.deletedAt })
          .from(teams)
          .where(inArray(teams.id, teamIds))
      : Promise.resolve([] as Array<{ id: unknown; name: unknown; deletedAt: unknown }>),
    personalOwnerIds.length
      ? db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, personalOwnerIds), eq(users.status, 'active')))
      : Promise.resolve([] as Array<{ id: unknown }>),
  ])
  const liveTeams = new Set(
    teamRows.filter((row) => row.deletedAt === null).map((row) => Number(row.id)),
  )
  const teamNameById = new Map(teamRows.map((row) => [Number(row.id), String(row.name)]))
  const activeOwners = new Set(activeOwnerRows.map((row) => Number(row.id)))
  const items: Array<{
    id: number
    name: string
    source: TaskCredentialSource
    teamName: string | null
    available: boolean
    availableReason: string | null
  }> = []
  for (const id of ids) {
    const row = rowsById.get(id)
    if (!row) continue
    // 团队已删 = 凭证已删：不返回条目（不再用 team_deleted 徽标展示）。
    if (row.teamId !== null && row.teamId !== undefined && !liveTeams.has(Number(row.teamId)))
      continue
    const verdict = judgeCredentialAccess(row, {
      declared: true,
      taskId: input.id,
      taskOpen: task.status === 'open',
      teamDeleted: false,
      ownerUserActive: activeOwners.has(Number(row.ownerUserId)),
      deleted: false,
    })
    const source: TaskCredentialSource =
      verdict.kind === 'task'
        ? 'task'
        : verdict.kind === 'personal'
          ? 'personal'
          : row.autoMaterialize
            ? 'auto'
            : 'team'
    items.push({
      id,
      name: String(row.name),
      source,
      teamName:
        row.teamId === null || row.teamId === undefined
          ? null
          : (teamNameById.get(Number(row.teamId)) ?? null),
      available: verdict.usable,
      availableReason: verdict.reason,
    })
  }
  return { items }
}

async function taskNameMaps(
  orm: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  rows: ReadonlyArray<{ teamId: number; repoId: number }>,
): Promise<{ teamNameById: Map<number, string>; repoNameById: Map<number, string> }> {
  const teamIds = [...new Set(rows.map((row) => Number(row.teamId)))]
  const repoIds = [...new Set(rows.map((row) => Number(row.repoId)))]
  const [teamRows, repoRows] = await Promise.all([
    teamIds.length === 0
      ? Promise.resolve([] as Array<{ id: number; name: string }>)
      : orm
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(inArray(teams.id, teamIds)),
    repoIds.length === 0
      ? Promise.resolve([] as Array<{ id: number; name: string }>)
      : orm
          .select({ id: repos.id, name: repos.name })
          .from(repos)
          .where(inArray(repos.id, repoIds)),
  ])
  return {
    teamNameById: new Map(teamRows.map((row) => [Number(row.id), String(row.name)])),
    repoNameById: new Map(repoRows.map((row) => [Number(row.id), String(row.name)])),
  }
}

function withTaskNames(
  row: typeof tasks.$inferSelect,
  names: { teamNameById: Map<number, string>; repoNameById: Map<number, string> },
) {
  return {
    ...row,
    teamName: names.teamNameById.get(Number(row.teamId)) ?? null,
    repoName: names.repoNameById.get(Number(row.repoId)) ?? null,
  }
}

const taskList: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      repoId: IdSchema.optional(),
      repoIds: z.array(IdSchema).max(1000).optional(),
      teamId: IdSchema.optional(),
      status: z.enum(['open', 'closed']).optional(),
      isRecurring: z.boolean().optional(),
      // 我的任务 = 我创建 ∪ 我负责 ∪ 我关注（Human 语义）。
      // webapp 的 open 列表改用客户端筛选；closed 是懒加载分页，仍用它保证 mine 语义。
      filter: z.literal('mine').optional(),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
      cursor: z.string().min(1).optional(),
    }),
    raw,
  )
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleTeamIds(ctx.deps.db.orm, actor))]
  const conditions = [
    // 查询期白名单下推：不可见团队的任务静默过滤（items 与 total 一致）。
    visible.length === 0 ? sql`false` : inArray(tasks.teamId, visible),
    // 软删库的历史任务与现状一致：不可见、详情 404。
    taskRepoNotDeleted(ctx.deps.db.orm),
  ]
  if (input.filter === 'mine') {
    conditions.push(
      or(
        eq(tasks.createdByUserId, actor.userId),
        eq(tasks.ownerUserId, actor.userId),
        exists(
          ctx.deps.db.orm
            .select({ id: taskUserStates.id })
            .from(taskUserStates)
            .where(
              and(
                eq(taskUserStates.taskId, tasks.id),
                eq(taskUserStates.userId, actor.userId),
                eq(taskUserStates.watching, true),
              ),
            ),
        ),
      )!,
    )
  }
  if (input.repoId !== undefined && input.repoIds !== undefined)
    throw new RpcError('InvalidParams', 'repoId 与 repoIds 不能同时使用')
  if (input.repoId !== undefined) conditions.push(eq(tasks.repoId, input.repoId))
  if (input.teamId !== undefined) conditions.push(eq(tasks.teamId, input.teamId))
  const repoIds = input.repoIds === undefined ? undefined : [...new Set(input.repoIds)].sort()
  if (repoIds !== undefined)
    conditions.push(repoIds.length === 0 ? sql`false` : inArray(tasks.repoId, repoIds))
  if (input.status !== undefined) conditions.push(eq(tasks.status, input.status))
  if (input.isRecurring !== undefined) conditions.push(eq(tasks.isRecurring, input.isRecurring))
  const paginated =
    input.limit !== undefined ||
    input.cursor !== undefined ||
    input.repoIds !== undefined ||
    input.teamId !== undefined
  if (!paginated) {
    const rows = await ctx.deps.db.orm
      .select()
      .from(tasks)
      .where(and(...conditions))
      .orderBy(desc(tasks.createdAt))
    if (rows.length === 0) return { items: [] }
    const deniedTaskIds = await ownerAccessDeniedTaskIds(ctx.deps.db.orm, rows)
    const names = await taskNameMaps(ctx.deps.db.orm, rows)
    const stateByTask = ctx.humanPrincipal
      ? await loadTaskUserStates(
          ctx.deps.db.orm,
          ctx.humanPrincipal.userId,
          rows.map((row) => Number(row.id)),
        )
      : undefined
    return {
      items: rows.map((row) => ({
        ...taskListRow(withTaskNames(row, names), deniedTaskIds.has(Number(row.id))),
        ...(stateByTask ? userStateFields(stateByTask.get(Number(row.id))) : {}),
      })),
    }
  }
  const limit = input.limit ?? DEFAULT_PAGE_SIZE
  const filter = JSON.stringify({
    repoId: input.repoId ?? null,
    repoIds: repoIds ?? null,
    teamId: input.teamId ?? null,
    status: input.status ?? null,
    isRecurring: input.isRecurring ?? null,
    filter: input.filter ?? null,
  })
  const cursor = decodePageCursor(input.cursor, { kind: 'task-list', filter })
  if (cursor)
    conditions.push(
      or(
        lt(tasks.updatedAt, cursor.value),
        and(eq(tasks.updatedAt, cursor.value), lt(tasks.id, cursor.id)),
      )!,
    )
  const rows = await ctx.deps.db.orm
    .select()
    .from(tasks)
    .where(and(...conditions))
    .orderBy(desc(tasks.updatedAt), desc(tasks.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  const totalConditions = cursor ? conditions.slice(0, -1) : conditions
  const [totalRow] = await ctx.deps.db.orm
    .select({ value: count() })
    .from(tasks)
    .where(and(...totalConditions))
  const deniedTaskIds = await ownerAccessDeniedTaskIds(ctx.deps.db.orm, pageRows)
  const names = await taskNameMaps(ctx.deps.db.orm, pageRows)
  const stateByTask = ctx.humanPrincipal
    ? await loadTaskUserStates(
        ctx.deps.db.orm,
        ctx.humanPrincipal.userId,
        pageRows.map((row) => Number(row.id)),
      )
    : undefined
  return {
    items: pageRows.map((row) => ({
      ...taskListRow(withTaskNames(row, names), deniedTaskIds.has(Number(row.id))),
      ...(stateByTask ? userStateFields(stateByTask.get(Number(row.id))) : {}),
    })),
    nextCursor:
      hasMore && last
        ? encodePageCursor({ kind: 'task-list', filter, value: last.updatedAt, id: last.id })
        : null,
    hasMore,
    total: totalRow?.value ?? 0,
  }
}

const taskEvents: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      afterEventId: z.number().int().min(0).optional(),
      throughEventId: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    }),
    raw,
  )
  const afterEventId = input.afterEventId ?? 0
  if (input.throughEventId !== undefined && input.throughEventId < afterEventId)
    throw new RpcError('InvalidParams', 'throughEventId 不能早于 afterEventId')
  const limit =
    input.throughEventId === undefined ? input.limit : (input.limit ?? DEFAULT_PAGE_SIZE)
  let query = ctx.deps.db.orm
    .select()
    .from(taskEventsTable)
    .where(
      and(
        eq(taskEventsTable.taskId, input.taskId),
        gt(taskEventsTable.id, afterEventId),
        input.throughEventId === undefined
          ? undefined
          : lte(taskEventsTable.id, input.throughEventId),
      ),
    )
    .orderBy(taskEventsTable.id)
    .$dynamic()
  if (limit !== undefined) query = query.limit(limit + 1)
  const rows = await query
  const hasMore = limit !== undefined && rows.length > limit
  const pageRows = limit === undefined ? rows : rows.slice(0, limit)
  const nextAfterEventId = pageRows.at(-1)?.id ?? afterEventId
  // 任务创建事件的正文是任务行当前描述：只有当前页含 task_created 才多读一次任务行。
  const creationDescription = pageRows.some((row) => row.type === 'task_created')
    ? (
        await ctx.deps.db.orm
          .select({ description: tasks.description })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1)
      )[0]?.description
    : null
  const items = await enrichPullRequestLinks(
    ctx.deps.db.orm,
    pageRows.map((row) => taskEventRow(taskCreatedContentRow(row, creationDescription))),
  )
  const names = await userDisplayNames(
    ctx.deps,
    items.filter((item) => item.authorType === 'user').map((item) => Number(item.authorId)),
  )
  return {
    items: items.map((item) => ({
      ...item,
      // 只有 user 作者取名；agent/user id 独立序列、会撞号，非 user 恒 null
      authorDisplayName:
        item.authorType === 'user' && Number.isInteger(item.authorId)
          ? (names.get(Number(item.authorId)) ?? null)
          : null,
    })),
    ...(limit === undefined ? {} : { nextAfterEventId, hasMore }),
  }
}

const taskSetParent: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      id: z.number().int().positive(),
      parentTaskId: z.number().int().positive().nullable(),
    }),
    raw,
  )
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx) => {
    const actor = await requireResourceActor(ctx)
    await assertTaskAccess(tx, actor, input.id)
    await assertValidParentLink(tx, actor, input.id, input.parentTaskId)
    const [updated] = await tx
      .update(tasks)
      .set({ parentTaskId: input.parentTaskId })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!updated) objectNotFound('task', input.id)
    return updated
  })
  return { id: task.id, parentTaskId: task.parentTaskId }
}

/**
 * 置顶/关注的写入身份：Human 写自己；Agent 必须是该任务的 executor，写任务负责人。
 * 与用户级记忆的写入口径一致：任务内、服务个人数据只允许 executor 写。
 */
function taskPreferenceUserId(
  ctx: HandlerCtx,
  task: Pick<typeof tasks.$inferSelect, 'ownerUserId' | 'executorAgentId' | 'agentIds'>,
): number {
  if (ctx.humanPrincipal) return ctx.humanPrincipal.userId
  if (!ctx.agentPrincipal) throw new RpcError('AuthenticationRequired', '需要登录')
  const agentId = ctx.agentPrincipal.agentId
  if (task.executorAgentId !== agentId || !task.agentIds.includes(agentId))
    throw new RpcError('PermissionDenied', '只有该任务的执行者可以设置置顶/关注')
  if (task.ownerUserId === null)
    throw new RpcError('InvalidParams', '任务没有负责人，不能置顶/关注')
  return Number(task.ownerUserId)
}

const taskPinned: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), pinned: z.boolean() }), raw)
  if (!ctx.humanPrincipal && !ctx.agentPrincipal)
    throw new RpcError('AuthenticationRequired', '需要登录')
  const { task, userId } = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      await assertTaskPreferenceTarget(tx, input.id)
      const current = await requiredTask(tx, input.id)
      const preferenceUserId = taskPreferenceUserId(ctx, current)
      const [existing] = await tx
        .select({ pinnedAt: taskUserStates.pinnedAt })
        .from(taskUserStates)
        .where(
          and(eq(taskUserStates.userId, preferenceUserId), eq(taskUserStates.taskId, input.id)),
        )
        .limit(1)
      const alreadyPinned = existing?.pinnedAt != null
      if (input.pinned !== alreadyPinned) {
        await upsertTaskUserState(tx, preferenceUserId, input.id, {
          pinnedAt: input.pinned ? Date.now() : null,
        })
        recordTaskChange(changes, 'updated', current)
      }
      return { task: current, userId: preferenceUserId }
    },
  )
  return taskUserPreferenceSnapshot(ctx.deps.db.orm, userId, task)
}

const taskWatching: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), watching: z.boolean() }), raw)
  if (!ctx.humanPrincipal && !ctx.agentPrincipal)
    throw new RpcError('AuthenticationRequired', '需要登录')
  const { task, userId } = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      await assertTaskPreferenceTarget(tx, input.id)
      const current = await requiredTask(tx, input.id)
      const preferenceUserId = taskPreferenceUserId(ctx, current)
      const [existing] = await tx
        .select({ watching: taskUserStates.watching })
        .from(taskUserStates)
        .where(
          and(eq(taskUserStates.userId, preferenceUserId), eq(taskUserStates.taskId, input.id)),
        )
        .limit(1)
      if (input.watching !== (existing?.watching ?? false)) {
        await upsertTaskUserState(tx, preferenceUserId, input.id, { watching: input.watching })
        recordTaskChange(changes, 'updated', current)
      }
      return { task: current, userId: preferenceUserId }
    },
  )
  return taskUserPreferenceSnapshot(ctx.deps.db.orm, userId, task)
}

const taskSetOwner: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ id: z.number().int().positive(), userId: z.number().int().positive().nullable() }),
    raw,
  )
  const ownerUserId = input.userId
  const auditActor = await requireAuditActor(ctx)
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const current = await requiredTask(tx, input.id)
    if (ownerUserId === null && (current.agentIds.length > 0 || current.pausedAgentIds.length > 0))
      throw new RpcError('InvalidParams', '进行中任务不能移除负责人，只能转交')
    if (ownerUserId !== null) {
      const [user] = await tx
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1)
      if (!user) objectNotFound('user', ownerUserId)
      if (user.status !== 'active') throw new RpcError('InvalidParams', '负责人必须是 active 用户')
      if (!(await isTaskOwnerCandidate(tx, Number(current.teamId), ownerUserId)))
        throw new RpcError('InvalidParams', '负责人必须是可见该代码库的 active 用户')
    }
    const previousOwnerUserId = current.ownerUserId == null ? null : Number(current.ownerUserId)
    // 换负责人会改变特权的权限来源：关闭特权，需新负责人重新开启，
    // 避免「成员先把自己设为负责人开特权、再把负责人转交超管」的提权链。
    const ownerChanged = previousOwnerUserId !== ownerUserId
    const [updated] = await tx
      .update(tasks)
      .set(ownerChanged ? { ownerUserId, privilegedMode: false } : { ownerUserId })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!updated) objectNotFound('task', input.id)
    if (ownerUserId !== null)
      await upsertTaskUserState(tx, ownerUserId, input.id, { watching: true })
    if (previousOwnerUserId !== ownerUserId)
      await recordAudit(tx, {
        action: 'task/setOwner',
        targetType: 'task',
        targetId: current.id,
        targetName: current.title,
        actor: auditActor,
        before: { ownerUserId: previousOwnerUserId },
        after: { ownerUserId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    recordTaskChange(changes, 'updated', updated)
    return updated
  })
  return taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task)
}

/**
 * Agent 改任务凭证声明的授权判定（单一实现）。
 *
 * - 特权执行者：沿用既有权限（任务负责人范围），可跨任务；
 * - 父任务在岗 executor：只能改直属、open 子任务的声明，且凭证必须已在父任务声明；
 * - 其余 Agent：拒绝。
 *
 * Human 不经过这里；方法级 gate 已放开，角色判定必须在本函数里兜住。
 */
async function assertAgentMayChangeTaskCredential(
  tx: TaskTransaction,
  ctx: HandlerCtx,
  targetTask: typeof tasks.$inferSelect,
  credentialId: number,
  action: 'authorize' | 'revoke',
): Promise<void> {
  const agent = ctx.agentPrincipal
  if (!agent) return
  const [authorTask] = await tx.select().from(tasks).where(eq(tasks.id, agent.taskId)).limit(1)
  if (!authorTask) objectNotFound('task', agent.taskId)
  if (isPrivilegedExecutorTask(authorTask, agent.agentId)) return
  const author = { type: 'agent' as const, id: agent.agentId, taskId: agent.taskId }
  if (!isParentExecutorOf(author, authorTask, targetTask)) {
    throw new RpcError(
      'PermissionDenied',
      action === 'authorize'
        ? '只有用户、特权执行者或父任务执行者可以授权凭证'
        : '只有用户、特权执行者或父任务执行者可以撤回凭证',
    )
  }
  if (!authorTask.credentialIds.includes(credentialId)) {
    throw new RpcError(
      'PermissionDenied',
      action === 'authorize'
        ? '该凭证未授权给父任务，不能授权给子任务'
        : '该凭证未授权给父任务，不能从子任务撤回',
    )
  }
}

const taskAuthorizeCredential: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, credentialId: IdSchema }), raw)
  const orm = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    const task = await assertTaskAccess(tx, actor, input.taskId)
    if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭，不能授权凭证')
    const [credential] = await tx
      .select({ id: credentials.id, taskId: credentials.taskId })
      .from(credentials)
      .where(and(eq(credentials.id, input.credentialId), isNull(credentials.deletedAt)))
      .limit(1)
    if (!credential) objectNotFound('credential', input.credentialId)
    if (credential.taskId !== null)
      throw new RpcError('InvalidParams', '任务临时凭证创建即授权，不能再次授权')
    await assertAgentMayChangeTaskCredential(tx, ctx, task, input.credentialId, 'authorize')
    await resolveAuthorizableCredentialIds(tx, {
      taskId: input.taskId,
      ids: [input.credentialId],
      actor,
    })
    // 行锁只为本任务 credentialIds 的读改写；删除凭证不回写数组，并发最多留下悬空 id，读侧会过滤。
    const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
    if (!locked) objectNotFound('task', input.taskId)
    if (locked.credentialIds.includes(input.credentialId)) return
    const next = mergeCredentialIds(locked.credentialIds, [input.credentialId])
    await tx
      .update(tasks)
      .set({ credentialIds: next, updatedAt: stamp() })
      .where(eq(tasks.id, input.taskId))
    await recordAudit(tx, {
      action: 'task/authorizeCredential',
      targetType: 'credential',
      targetId: input.credentialId,
      targetName: null,
      actor: auditActor,
      before: { credentialIds: locked.credentialIds },
      after: { credentialIds: next },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  })
  return { taskId: input.taskId, credentialId: input.credentialId, authorized: true }
}

const taskRevokeCredential: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, credentialId: IdSchema }), raw)
  const orm = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    const task = await assertTaskAccess(tx, actor, input.taskId)
    if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭，不能撤回凭证')
    const [credential] = await tx
      .select({ id: credentials.id, taskId: credentials.taskId })
      .from(credentials)
      .where(and(eq(credentials.id, input.credentialId), isNull(credentials.deletedAt)))
      .limit(1)
    if (credential && credential.taskId !== null)
      throw new RpcError('InvalidParams', '任务临时凭证请使用 credential/delete 删除')
    await assertAgentMayChangeTaskCredential(tx, ctx, task, input.credentialId, 'revoke')
    const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
    if (!locked) objectNotFound('task', input.taskId)
    if (!locked.credentialIds.includes(input.credentialId)) return
    const next = locked.credentialIds.filter((id) => Number(id) !== input.credentialId)
    await tx
      .update(tasks)
      .set({ credentialIds: next, updatedAt: stamp() })
      .where(eq(tasks.id, input.taskId))
    await recordAudit(tx, {
      action: 'task/revokeCredential',
      targetType: 'credential',
      targetId: input.credentialId,
      targetName: null,
      actor: auditActor,
      before: { credentialIds: locked.credentialIds },
      after: { credentialIds: next },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  })
  const computers = [
    ...new Set(
      (
        await orm
          .select({ computerId: sessions.computerId })
          .from(sessions)
          .where(eq(sessions.taskId, input.taskId))
      ).map((row) => Number(row.computerId)),
    ),
  ]
  for (const computerId of computers) {
    void ctx.deps.daemonClient
      .credentialCleanup(computerId, input.taskId, input.credentialId, ctx.requestId)
      .catch((error) => {
        console.error('[task/revokeCredential] daemon cleanup failed', {
          computerId,
          taskId: input.taskId,
          credentialId: input.credentialId,
          error: String(error),
        })
      })
  }
  return { taskId: input.taskId, credentialId: input.credentialId, revoked: true }
}

export function registerTaskRoutes(register: Register) {
  register('task/create', taskCreate)
  register('task/get', taskGet)
  register('task/getLatestRecurringInstance', taskLatestRecurringInstance)
  register('task/getCredentials', taskGetCredentials)
  register('task/authorizeCredential', taskAuthorizeCredential)
  register('task/revokeCredential', taskRevokeCredential)
  register('task/markReadThrough', taskMarkReadThrough)
  register('task/list', taskList)
  register('task/getEvents', taskEvents)
  register('task/setParent', taskSetParent)
  register('task/setPinned', taskPinned)
  register('task/setWatching', taskWatching)
  register('task/setOwner', taskSetOwner)
}
