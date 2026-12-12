import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { assertActiveAgentIds } from './active-agents.js'
import { recordAudit, requireAuditActor } from './audit.js'
import {
  IdSchema,
  markdownLinkText,
  numberArray,
  objectNotFound,
  parse,
  type Register,
} from './business-shared.js'
import { type CommittedChangeSet, recordTaskChange } from './committed-changes.js'
import { repos, sessions, taskEvents, tasks } from './db/schema.js'
import { assertMarkdownOrThrow } from './markdown-gate.js'
import { extractMentions } from './markdown-mentions.js'
import {
  assertRecurringAgentSelection,
  assertSchedule,
  assertTimeZone,
  nextOccurrence,
  normalizeRecurrenceRule,
  recurringCursor,
} from './recurrence.js'
import { closeTaskAndChainRecurring, triggerRecurringOccurrence } from './recurring-task.js'
import {
  canReadTeam,
  type RepoReadActor,
  resolveReferencedRepoIds,
  teamMemberUserIds,
} from './repo-visibility.js'
import {
  isParentExecutorOf,
  isPrivilegedExecutor as isPrivilegedExecutorByOrm,
  resolveRequestAuthor,
} from './request-author-context.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
import {
  enqueueSearchRefresh,
  enqueueSearchRefreshes,
  taskContentSearchSources,
} from './search/search-outbox.js'
import { shouldResetSessionsOnReopen } from './session-planner.js'
import type { AppliedTaskAgentChange, TaskAgentSnapshot } from './task-agent-changes.js'
import { isBriefingComment } from './task-briefing.js'
import {
  assertAllowedTaskAgentIds,
  taskStatePrincipal,
  taskUserSnapshot,
} from './task-collaboration.js'
import { deleteTaskCredentials } from './task-credentials.js'
import {
  type Author,
  type LockedTask,
  lockTaskRows,
  recordTaskEvent,
  type TaskEventInput,
  type TaskTransaction,
} from './task-events.js'
import { resolveOwnerAccess } from './task-owner-access.js'
import { assertValidParentLink } from './task-parent.js'
import { applyRepoChange, applyTeamChange } from './task-repo-change.js'
import { wallPartsInZone, zonedWallToEpoch } from './timezone.js'
import { LIGHT_REPLY_MAX_BYTES } from './workflow-config.js'
import {
  WORKFLOW_EVENT_TYPE,
  type WorkflowAction,
  workflowActionLabel,
  workflowStageLabel,
} from './workflow-labels.js'
import { isStageAllowed, transition } from './workflow-rules.js'

function isActiveRole(task: LockedTask, author: Author, role: 'executor' | 'reviewer'): boolean {
  if (author.type !== 'agent' || author.taskId !== task.id || task.status !== 'open') return false
  const roleAgentId = role === 'executor' ? task.executorAgentId : task.reviewerAgentId
  return roleAgentId === author.id && task.agentIds.includes(author.id)
}

/** reviewer 分身；任务没有独立 reviewer 时，executor 兼任审查者。 */
function isReviewerActor(task: LockedTask, author: Author): boolean {
  if (isActiveRole(task, author, 'reviewer')) return true
  return task.reviewerAgentId === null && isActiveRole(task, author, 'executor')
}

function executorDenied(action: WorkflowAction, stage: string): string {
  return `${workflowActionLabel(action, stage)}只能由任务的执行者发起`
}

function reviewerDenied(action: WorkflowAction, stage: string): string {
  return `${workflowActionLabel(action, stage)}只能由任务的审查者发起`
}

/** 负责人动作只有负责人能做；负责人为空时也是同一句，不再解释「还没有负责人」。 */
function ownerDenied(action: WorkflowAction, stage: string): string {
  return `${workflowActionLabel(action, stage)}只能由任务负责人发起`
}

export interface ApplyWorkflowInput {
  taskId: number
  action: WorkflowAction
  content: string
  author: Author
  /** accept / reviewer reject 指向被审评论。 */
  reactionToEventId?: number | undefined
  taskSnapshot?: LockedTask | undefined
  authorTaskSnapshot?: LockedTask | undefined
  agentUpdate?:
    | {
        changes: AppliedTaskAgentChange[]
        task: TaskAgentSnapshot
      }
    | undefined
  /** 凭证 mention 是否允许并入任务（人类作者或特权执行者，由调用方判定一次）。 */
  credentialMentionAllowed?: boolean
  /** 写入门用的 actor（流程动作发起人解析后的身份）；缺省视为无权限。 */
  repoReadActor?: RepoReadActor | null | undefined
  /** 署名：本次流程动作由哪把程序令牌发起。 */
  programTokenId?: number | undefined
  /** 外部对象键（幂等）；落在本次生成的 comment / reaction / workflow_action 事件上。 */
  externalSourceKey?: string | undefined
}

export interface AppliedWorkflow {
  eventId: number
  /** 实际落库的事件类型；调用方用它做通知判定，不再复刻分类规则。 */
  eventType: 'comment' | 'reaction' | 'workflow_action'
  /** 本次实际写入 child_event 的父任务 id；父 executor 自执 / 特权动作 / 无父任务时为 null。 */
  childEventParentTaskId: number | null
  /** 与 reactionToEventId 成对：我回复的那条事件的 workflowAction；无目标时为 null。 */
  reactionToWorkflowAction: string | null
}

/**
 * 单一流程动作入口：按（动作 + 阶段 + 角色）判定，写正确形态的事件并推进阶段。
 * 阶段效果只由 transition 决定，不因调用方而变；调用方只过权限。
 */
export async function applyWorkflow(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  input: ApplyWorkflowInput,
): Promise<AppliedWorkflow> {
  const { action, author } = input
  const task = input.taskSnapshot ?? (await lockTaskRows(tx, [input.taskId]))[0]
  if (!task) objectNotFound('task', input.taskId)
  // 写前补负责人 + 负责人权限判定，只走这一个入口。
  const owner = await resolveOwnerAccess(tx, task, author, input.authorTaskSnapshot)

  if (action === 'enter-privileged' || action === 'exit-privileged') {
    // 特权的权限来源是任务负责人；开启只允许负责人本人，禁止成员或 Agent 开启后把它控制的
    // Agent 转授成负责人权限。关闭仍允许负责人与 privileged executor。
    const allowed = action === 'enter-privileged' ? owner.taskOwner : owner.ownerOrPrivileged
    if (!allowed) throw new RpcError('PermissionDenied', '没有执行该流程动作的权限')
    const entering = action === 'enter-privileged'
    if (
      task.status !== 'open' ||
      (entering && task.workflowStage === 'done') ||
      task.privilegedMode === entering
    )
      throw new RpcError('InvalidWorkflowTransition', '当前流程阶段不允许该动作')
    const eventId = await recordTaskEvent(
      tx,
      {
        taskId: input.taskId,
        type: 'workflow_action',
        workflowAction: action,
        oldStage: task.workflowStage,
        newStage: task.workflowStage,
        content: input.content,
        author,
        ...(input.credentialMentionAllowed ? { credentialMentionAllowed: true } : {}),
        referencedRepoActor: input.repoReadActor ?? null,
        ...(input.agentUpdate ? { agentUpdate: input.agentUpdate } : {}),
      },
      changes,
      // task 已在本函数入口锁过（或由调用方锁过后传入），不必再锁一次。
      task,
    )
    return {
      eventId,
      childEventParentTaskId: null,
      eventType: 'workflow_action',
      reactionToWorkflowAction: null,
    }
  }

  // 目标事件（accept / reviewer reject 的审查对象；proposal / acceptance 的回复对象）：
  // 必须存在且属于本任务。
  let target:
    | {
        id: number
        type: string
        authorType: string
        workflowAction: string | null
        content: string | null
      }
    | undefined
  if (input.reactionToEventId !== undefined) {
    ;[target] = await tx
      .select({
        id: taskEvents.id,
        type: taskEvents.type,
        authorType: taskEvents.authorType,
        workflowAction: taskEvents.workflowAction,
        content: taskEvents.content,
      })
      .from(taskEvents)
      .where(and(eq(taskEvents.id, input.reactionToEventId), eq(taskEvents.taskId, task.id)))
      .limit(1)
    if (!target) throw new RpcError('InvalidParams', '目标事件不存在或不属于本任务')
    // 目标只能是一条评论：轻回复、流程动作等没有可挂靠的卡片，不能当回复或审查目标。
    if (target.type !== 'comment') throw new RpcError('InvalidParams', '审查对象必须是一条评论')
    // 呈报判定只约束审查动作：被审对象是不是呈报，决定审批能不能落地。
    // 提案 / 验收的指针只是「回复哪条评论」，不参与审批，可以指向用户评论（task 45597）。
    if (action !== 'proposal' && action !== 'acceptance') {
      // 呈报判定和读投影、daemon 同一个来源：Agent 发的、正文直接 @ 用户的评论。
      // 普通评论不能被当成呈报，避免在评论上完成审批。
      const targetIsUserReport = isBriefingComment({
        type: target.type,
        authorType: target.authorType,
        content: target.content,
      })
      if (!targetIsUserReport)
        throw new RpcError('InvalidParams', '审查对象必须是呈报：提案、验收或 @ 用户的汇报')
    }
  }

  const reviewerActor = isReviewerActor(task, author)
  const ownerForm = owner.ownerForm

  let eventType: 'comment' | 'reaction' | 'workflow_action'
  let targetAction: string | null = null
  switch (action) {
    case 'proposal':
    case 'acceptance':
      if (!isActiveRole(task, author, 'executor'))
        throw new RpcError('PermissionDenied', executorDenied(action, task.workflowStage))
      if (!isStageAllowed(action, task.workflowStage))
        throw new RpcError('InvalidWorkflowTransition', '当前流程阶段不允许该动作')
      eventType = WORKFLOW_EVENT_TYPE[action]
      break
    case 'accept':
      if (!reviewerActor)
        throw new RpcError('PermissionDenied', reviewerDenied(action, task.workflowStage))
      if (!target) throw new RpcError('InvalidParams', '审查通过必须指向呈报')
      // accept 复用轻回复的 8 字节定义：短正文落 reaction，长正文落 comment。
      eventType =
        input.content.trim() && Buffer.byteLength(input.content, 'utf8') > LIGHT_REPLY_MAX_BYTES
          ? 'comment'
          : WORKFLOW_EVENT_TYPE.accept
      targetAction = target.workflowAction
      break
    case 'reject':
      if (reviewerActor && input.reactionToEventId !== undefined) {
        // reviewer 退回 = comment + 指针 + 必填原因。
        eventType = 'comment'
        targetAction = target?.workflowAction ?? null
      } else if (reviewerActor && !ownerForm) {
        throw new RpcError('InvalidParams', '审查退回必须指向呈报')
      } else if (ownerForm) {
        // owner / 父任务退回 = 任务级 workflow_action，无指针；按钮矩阵只在验收阶段。
        if (!isStageAllowed('reject', task.workflowStage))
          throw new RpcError('InvalidWorkflowTransition', '退回实施只能在验收阶段执行')
        eventType = 'workflow_action'
      } else {
        throw new RpcError('PermissionDenied', reviewerDenied(action, task.workflowStage))
      }
      break
    case 'confirm':
    case 'rediscuss':
    case 'end':
      if (!ownerForm)
        throw new RpcError('PermissionDenied', ownerDenied(action, task.workflowStage))
      if (!isStageAllowed(action, task.workflowStage))
        throw new RpcError('InvalidWorkflowTransition', '当前流程阶段不允许该动作')
      eventType = WORKFLOW_EVENT_TYPE[action]
      break
  }

  // 审查动作（accept / 带呈报指针的 reviewer reject）只能作用于当前阶段有效的呈报：
  // 提案：讨论 / 实施 / 验收；验收：实施 / 验收。owner reject 没有呈报指针，不受影响。
  if (
    (targetAction === 'proposal' || targetAction === 'acceptance') &&
    !isStageAllowed(targetAction, task.workflowStage)
  )
    throw new RpcError('InvalidWorkflowTransition', '被审呈报不属于当前流程阶段')

  const toStage =
    transition({
      action,
      stage: task.workflowStage,
      targetAction,
      taskLevel: eventType === 'workflow_action',
    }) ?? task.workflowStage
  const decisionAccepted =
    action === 'accept' &&
    ((targetAction === 'proposal' && toStage === 'discussing') ||
      (targetAction === 'acceptance' && toStage === 'acceptance'))
  // 提案/验收被接受后只剩负责人：暂停自动跟进（只清活动时间，保留开启状态）。
  // 父任务与子任务互不影响，这里不看子任务。
  // eventType 是运行时选的联合，逐字段构造后按 TaskEventInput 收窄（形态与列写入都由 recordTaskEvent 保证）。
  const eventInput = {
    taskId: input.taskId,
    type: eventType,
    workflowAction: action,
    oldStage: task.workflowStage,
    newStage: toStage,
    content: input.content,
    author,
    ...(input.credentialMentionAllowed ? { credentialMentionAllowed: true } : {}),
    referencedRepoActor: input.repoReadActor ?? null,
    ...(input.programTokenId === undefined ? {} : { programTokenId: input.programTokenId }),
    ...(input.externalSourceKey === undefined
      ? {}
      : { externalSourceKey: input.externalSourceKey }),
    // accept(reaction/comment) / reviewer reject(comment) 带指针；proposal / acceptance / owner 动作无指针。
    ...(eventType !== 'workflow_action' && input.reactionToEventId !== undefined
      ? { reactionToEventId: input.reactionToEventId }
      : {}),
    ...(input.agentUpdate ? { agentUpdate: input.agentUpdate } : {}),
    ...(decisionAccepted ? { awaitsOwnerConfirm: true } : {}),
  } as TaskEventInput
  // task 来自 taskSnapshot（调用方已在同一事务锁过）或本函数自己的 requiredTask，仍是当前值。
  const eventId = await recordTaskEvent(tx, eventInput, changes, task)

  // 阶段变化照常写父任务流；accept 提案 / 验收时（即使阶段不变）也写一条决策通知。
  let childEventParentTaskId: number | null = null
  if (toStage !== task.workflowStage || decisionAccepted) {
    const parentTaskId = task.parentTaskId
    const isParentAuthor = author.type === 'agent' && author.taskId === parentTaskId
    if (parentTaskId !== null && !isParentAuthor) {
      // 写父任务事件前把父/子两行按 id 升序预锁，避免反向锁序死锁。
      await lockTaskRows(tx, [task.id, parentTaskId])
      const content =
        toStage !== task.workflowStage
          ? `[子任务「${markdownLinkText(task.title)}」${workflowActionLabel(action, task.workflowStage)}：${workflowStageLabel(task.workflowStage)} → ${workflowStageLabel(toStage)}](mention://taskevent/${task.id}/${eventId})`
          : `[子任务「${markdownLinkText(task.title)}」${targetAction === 'proposal' ? '提案已通过审查，待批准实施' : '验收已通过审查，待验收通过'}](mention://taskevent/${task.id}/${eventId})`
      await recordTaskEvent(
        tx,
        {
          taskId: parentTaskId,
          type: 'child_event',
          relatedTaskId: task.id,
          workflowAction: action,
          oldStage: task.workflowStage,
          newStage: toStage,
          content,
        },
        changes,
      )
      childEventParentTaskId = parentTaskId
    }
  }
  return { eventId, childEventParentTaskId, eventType, reactionToWorkflowAction: targetAction }
}

async function requiredTask(tx: TaskTransaction, taskId: number): Promise<LockedTask> {
  const task = (await lockTaskRows(tx, [taskId]))[0]
  if (!task) objectNotFound('task', taskId)
  return task
}

/** 任务库已软删（或行缺失）。 */
async function taskRepoDeleted(tx: TaskTransaction, repoId: number): Promise<boolean> {
  const [repo] = await tx
    .select({ deletedAt: repos.deletedAt })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  return !repo || repo.deletedAt !== null
}

/** 描述与重复设置只在「待办」时可改：任务开放且没有任何 Agent（含已暂停）。 */
function isDescriptionEditable(task: LockedTask): boolean {
  return task.status === 'open' && task.agentIds.length === 0 && task.pausedAgentIds.length === 0
}

// 同一"任务不可编辑"条件只保留一套文案，不在每个字段各写一句。
const TASK_CLOSED_MESSAGE = '任务已关闭，设置不可修改'
const TASK_RUNNING_MESSAGE = '任务已开始运行，设置不可修改'
function lockedTaskMessage(task: LockedTask): string {
  return task.status === 'open' ? TASK_RUNNING_MESSAGE : TASK_CLOSED_MESSAGE
}

const taskUpdate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      id: z.number().int().positive(),
      teamId: IdSchema.optional(),
      repoId: IdSchema.optional(),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      parentTaskId: z.number().int().positive().nullable().optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      timezone: z.string().min(1).optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
      credentialIds: z.unknown().optional(),
    }),
    raw,
  )
  if (input.credentialIds !== undefined)
    throw new RpcError(
      'InvalidParams',
      '任务凭证请使用 task/authorizeCredential / task/revokeCredential',
    )
  const actor = await requireResourceActor(ctx)
  await assertTaskAccess(ctx.deps.db.orm, actor, input.id)
  // 发布口：只校验 Agent 本次新增的描述；与当前描述相同则不重检。
  if (input.description !== undefined) {
    const author = await resolveRequestAuthor(ctx)
    if (author.type === 'agent') {
      const [existing] = await ctx.deps.db.orm
        .select({ description: tasks.description })
        .from(tasks)
        .where(eq(tasks.id, input.id))
        .limit(1)
      if (existing && existing.description !== input.description)
        await assertMarkdownOrThrow(input.description, '任务描述', ctx.requestId)
    }
  }
  const auditActor = await requireAuditActor(ctx)
  const updated = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      // 目标库先于任务行加锁，与 task/create 的锁序一致，避免并发换库 / 建任务死锁。
      if (input.repoId !== undefined)
        await tx
          .select({ id: repos.id })
          .from(repos)
          .where(eq(repos.id, input.repoId))
          .limit(1)
          .for('update')
      const current = await requiredTask(tx, input.id)
      // 只提交 timezone：待办任务单独改时区。规则文本、周几 / 几号 / 几点都不动；
      // 把 dtstart 的同一墙钟时间锚到新时区，并按新时区重算下一次触发。
      const nextTimezone = input.timezone
      if (
        nextTimezone !== undefined &&
        input.isRecurring === undefined &&
        input.recurrenceRule === undefined &&
        input.dtstart === undefined &&
        input.recurringAgentIds === undefined &&
        input.title === undefined &&
        input.description === undefined &&
        input.teamId === undefined &&
        input.repoId === undefined &&
        input.parentTaskId === undefined
      ) {
        if (!isDescriptionEditable(current))
          throw new RpcError('InvalidParams', lockedTaskMessage(current))
        assertTimeZone(nextTimezone)
        const at = Date.now()
        let dtstart = current.dtstart
        let nextRunAt = current.nextRunAt
        if (current.isRecurring && current.recurrenceRule !== null && current.dtstart !== null) {
          const wall = wallPartsInZone(current.timezone, current.dtstart)
          dtstart = zonedWallToEpoch(nextTimezone, wall)
          nextRunAt = nextOccurrence(
            { recurrenceRule: current.recurrenceRule, dtstart, timezone: nextTimezone },
            at,
          )
        }
        const [task] = await tx
          .update(tasks)
          .set({ timezone: nextTimezone, dtstart, nextRunAt, updatedAt: at })
          .where(eq(tasks.id, input.id))
          .returning()
        if (!task) objectNotFound('task', input.id)
        recordTaskChange(changes, 'updated', task)
        return task
      }
      const currentTeamId = Number(current.teamId)
      const nextTeamId = input.teamId ?? currentTeamId
      const teamChanged = nextTeamId !== currentTeamId
      const repoChanged = input.repoId !== undefined && input.repoId !== current.repoId
      // 归属变更与标题/描述/重复设置同事务：任一失败一起回滚。仅「从未开始」的任务可变更。
      if (teamChanged) await applyTeamChange(tx, actor, current, nextTeamId, input.repoId)
      else if (repoChanged && input.repoId !== undefined)
        await applyRepoChange(tx, actor, current, input.repoId)
      if (teamChanged)
        await recordAudit(tx, {
          action: 'task/setTeam',
          targetType: 'task',
          targetId: current.id,
          targetName: current.title,
          actor: auditActor,
          before: { teamId: currentTeamId, repoId: current.repoId },
          after: {
            teamId: nextTeamId,
            repoId: input.repoId ?? current.repoId,
          },
          sourceIp: ctx.sourceIp ?? null,
          requestId: ctx.requestId,
        })
      // 描述确有变化且任务不是「待办」时拒绝：运行中（有 Agent）或已关闭都锁定。
      if (
        input.description !== undefined &&
        input.description !== current.description &&
        !isDescriptionEditable(current)
      ) {
        // 重复任务已开始时描述冻结：改标准要替代出一个新实例，报错直接给出下一步。
        if (current.status === 'open' && current.isRecurring)
          throw new RpcError(
            'InvalidParams',
            `${lockedTaskMessage(current)}；改重复任务的描述用 task create --replace ${current.id} 替代`,
          )
        throw new RpcError('InvalidParams', lockedTaskMessage(current))
      }
      // 标题只在任务关闭后锁定；开放任务（含进行中）保持可改。
      if (input.title !== undefined && input.title !== current.title && current.status !== 'open') {
        throw new RpcError('InvalidParams', TASK_CLOSED_MESSAGE)
      }
      // 时区是规则日历的解释锚，不单独改：必须与规则 + 开始时间同一次提交。
      if (
        input.timezone !== undefined &&
        (input.recurrenceRule === undefined || input.dtstart === undefined)
      )
        throw new RpcError('InvalidParams', '修改时区需要同时提交重复规则和开始时间')
      const recurringChanged =
        input.isRecurring !== undefined ||
        input.recurrenceRule !== undefined ||
        input.dtstart !== undefined ||
        input.timezone !== undefined ||
        input.recurringAgentIds !== undefined
      // 重复设置只在「待办」时可改：运行中（有 Agent）或已关闭都锁定。
      if (recurringChanged && !isDescriptionEditable(current)) {
        throw new RpcError('InvalidParams', lockedTaskMessage(current))
      }
      const isRecurring = input.isRecurring ?? current.isRecurring
      const recurrenceRule = isRecurring
        ? input.recurrenceRule === undefined
          ? current.recurrenceRule
          : input.recurrenceRule === null
            ? null
            : normalizeRecurrenceRule(input.recurrenceRule)
        : null
      const dtstart = isRecurring
        ? input.dtstart === undefined
          ? current.dtstart
          : input.dtstart
        : null
      const timezone = input.timezone ?? current.timezone
      if (
        input.recurrenceRule !== undefined ||
        input.dtstart !== undefined ||
        input.timezone !== undefined
      )
        assertSchedule({ recurrenceRule, dtstart, timezone })
      const recurring = recurringChanged
        ? {
            isRecurring,
            // 首次打开重复时写入系列 ID = 自身任务 ID；关闭重复时保留历史归属。
            recurringSeriesId: isRecurring
              ? (current.recurringSeriesId ?? Number(current.id))
              : current.recurringSeriesId,
            recurrenceRule,
            dtstart,
            recurringAgentIds: isRecurring
              ? [...new Set(input.recurringAgentIds ?? current.recurringAgentIds)]
              : [],
            timezone,
            nextRunAt: recurringCursor({ enabled: isRecurring, recurrenceRule, dtstart, timezone }),
          }
        : null
      if (recurring) {
        // 只在显式改默认智能体 / 首次打开重复时要求 1—2 个；已暂停的空系列不挡住改文案。
        if (
          input.recurringAgentIds !== undefined ||
          (input.isRecurring === true && !current.isRecurring)
        )
          assertRecurringAgentSelection(recurring.recurringAgentIds)
        await assertActiveAgentIds(tx, recurring.recurringAgentIds)
        await assertAllowedTaskAgentIds(tx, {
          actor,
          // 团队/库在同一次保存内变更时，候选按变更后的团队判定。
          teamId: nextTeamId,
          // 存量 recurringAgentIds 允许保留（不因历史值不再属于候选而挡住周期编辑），
          // 新增值仍受候选集限制。
          memberIds: [...current.agentIds, ...current.pausedAgentIds, ...current.recurringAgentIds],
          agentIds: recurring.recurringAgentIds,
        })
      }
      // 描述变化时重解析 repo mention：走与评论同一道写门（只校验新增差集），并入不删除。
      let nextReferencedRepoIds: number[] | undefined
      if (input.description !== undefined && input.description !== current.description) {
        const mentions = extractMentions(input.description)
        const existingRepoIds = new Set(
          numberArray(current.referencedRepoIds).map((id) => Number(id)),
        )
        const incomingRepoIds = mentions.repoIds.filter((id) => !existingRepoIds.has(Number(id)))
        const resolvedRepoIds = await resolveReferencedRepoIds(tx, actor, incomingRepoIds)
        nextReferencedRepoIds = [...new Set([...current.referencedRepoIds, ...resolvedRepoIds])]
      }
      const parentChanged =
        input.parentTaskId !== undefined && input.parentTaskId !== current.parentTaskId
      if (input.parentTaskId !== undefined)
        await assertValidParentLink(tx, actor, input.id, input.parentTaskId)
      const [task] = await tx
        .update(tasks)
        .set({
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(parentChanged ? { parentTaskId: input.parentTaskId } : {}),
          ...(recurring ?? {}),
          ...(nextReferencedRepoIds === undefined
            ? {}
            : { referencedRepoIds: nextReferencedRepoIds }),
          updatedAt: Date.now(),
        })
        .where(eq(tasks.id, input.id))
        .returning()
      if (!task) objectNotFound('task', input.id)
      const titleChanged = input.title !== undefined && input.title !== current.title
      if (
        titleChanged ||
        (input.description !== undefined && input.description !== current.description)
      ) {
        // 描述变更：任务工作项会同时重写任务文档与描述文档。
        await enqueueSearchRefresh(tx, 'task', task.id, task.updatedAt)
        // 标题写进了每条内容文档：改名后不重刷，历史事件仍会命中旧标题。
        // 只重刷「已索引窗口」内的事件（前 1000 条）与该任务的附件，避免把未索引事件补进来。
        if (titleChanged) {
          const sources = await taskContentSearchSources(tx, task.id)
          await enqueueSearchRefreshes(tx, sources, task.updatedAt)
        }
      }
      recordTaskChange(changes, 'updated', task)
      return task
    },
  )
  ctx.deps.coordinator.wakeTask(input.id)
  return taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), updated)
}

const taskAuto: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), enabled: z.boolean() }), raw)
  await assertTaskAccess(ctx.deps.db.orm, await requireResourceActor(ctx), input.id)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const current = await requiredTask(tx, input.id)
    if (input.enabled && (current.status === 'closed' || current.workflowStage === 'done'))
      throw new RpcError('InvalidParams', '任务已完成或已关闭，无法开启自动跟进')
    // 只许关不许开：开启走与流程动作同一个负责人判定（没负责人时创建人先补为负责人）。
    if (input.enabled) {
      const authorTask =
        author.type === 'agent' && author.taskId !== null
          ? (await lockTaskRows(tx, [author.taskId]))[0]
          : undefined
      const owner = await resolveOwnerAccess(tx, current, author, authorTask)
      if (!owner.ownerForm)
        throw new RpcError('PermissionDenied', '开启自动跟进只能由任务负责人发起')
    }
    const at = Date.now()
    const [task] = await tx
      .update(tasks)
      .set({
        autoFollowUpEnabled: input.enabled,
        autoFollowUpLastActivityAt: at,
        updatedAt: at,
      })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!task) objectNotFound('task', input.id)
    recordTaskChange(changes, 'updated', task)
    return task
  })
  return taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task)
}

/**
 * 任务关闭后异步通知该任务的电脑清掉本机凭证文件（best effort）。
 *
 * 复用删除单个凭证时就有的 session/credentialCleanup：Server 侧凭证已在关闭事务里软删，
 * 这里只是尽快清掉本机明文副本；Daemon 离线或失败由 10 分钟后的任务清理兜底。
 */
function notifyClosedTaskCredentialCleanup(
  ctx: HandlerCtx,
  taskId: number,
  credentialIds: readonly number[],
): void {
  void (async () => {
    const rows = await ctx.deps.db.orm
      .select({ computerId: sessions.computerId })
      .from(sessions)
      .where(eq(sessions.taskId, taskId))
    const computerIds = [...new Set(rows.map((row) => Number(row.computerId)))]
    for (const computerId of computerIds) {
      for (const credentialId of credentialIds) {
        void ctx.deps.daemonClient
          .credentialCleanup(computerId, taskId, credentialId, ctx.requestId)
          .catch((error) => {
            console.error('[task/close] daemon credential cleanup failed', {
              computerId,
              credentialId,
              error: String(error),
            })
          })
      }
    }
  })().catch((error) => {
    console.error('[task/close] daemon credential cleanup fan-out failed', {
      taskId,
      error: String(error),
    })
  })
}

const taskLifecycle =
  (kind: 'close' | 'reopen'): RpcHandler =>
  async (ctx, raw) => {
    const input = parse(
      z.object({
        id: z.number().int().positive(),
        ...(kind === 'close' ? { permanent: z.boolean().optional() } : {}),
      }),
      raw,
    )
    const author = await Promise.resolve(resolveRequestAuthor(ctx))
    const actor = await requireResourceActor(ctx)
    const { task, deletedCredentialIds } = await ctx.deps.committedChanges.transaction(
      ctx.deps.db.orm,
      async (tx, changes) => {
        const current = await requiredTask(tx, input.id)
        if (kind === 'close' && (await taskRepoDeleted(tx, current.repoId)))
          throw new RpcError('ObjectNotFound', '对象不存在', {
            objectType: 'task',
            objectId: String(input.id),
          })
        // 软删当前库：仅「原 owner/成员或超管」保留既有 RepoDeleted；其余走原授权块 → 403
        if (kind === 'reopen' && (await taskRepoDeleted(tx, current.repoId))) {
          const memberIds = await teamMemberUserIds(tx, Number(current.teamId))
          if (actor.isSuperAdmin || (author.type === 'user' && memberIds.has(actor.userId)))
            throw new RpcError('RepoDeleted', '该代码库已删除，请先更换代码库后再重开')
        }
        // 关闭/重开：用户成员 / 父 executor（不受成员限制）/ 特权 executor（受 owner 上限）/ 超管。
        if (!actor.isSuperAdmin) {
          let allowed = false
          if (author.type === 'user') {
            allowed = await canReadTeam(tx, actor, Number(current.teamId))
          } else {
            const authorTask =
              author.taskId === null ? undefined : (await lockTaskRows(tx, [author.taskId]))[0]
            if (isParentExecutorOf(author, authorTask, current)) allowed = true
            else if (
              (await canReadTeam(tx, actor, Number(current.teamId))) &&
              (await isPrivilegedExecutorByOrm(tx, author))
            )
              allowed = true
          }
          if (!allowed) throw new RpcError('PermissionDenied', '没有执行该流程动作的权限')
        }
        if (kind === 'reopen' && (await taskRepoDeleted(tx, current.repoId)))
          throw new RpcError('RepoDeleted', '该代码库已删除，请先更换代码库后再重开')
        const at = Date.now()
        const resetSessions =
          kind === 'reopen' &&
          shouldResetSessionsOnReopen(current, at, ctx.deps.taskCleanupTtlSeconds)
        let deletedCredentialIds: number[] = []
        if (kind === 'close') {
          deletedCredentialIds = await deleteTaskCredentials(tx, input.id, at)
          await closeTaskAndChainRecurring(
            tx,
            changes,
            input.id,
            at,
            author,
            input.permanent === true,
            ctx.humanPrincipal?.programTokenId,
          )
        } else {
          await recordTaskEvent(
            tx,
            {
              taskId: input.id,
              type: 'task_reopened',
              author,
              at,
              ...(resetSessions ? { resetSessions: true as const } : {}),
              ...(ctx.humanPrincipal?.programTokenId === undefined
                ? {}
                : { programTokenId: ctx.humanPrincipal.programTokenId }),
            },
            changes,
          )
        }
        return { task: await requiredTask(tx, input.id), deletedCredentialIds }
      },
    )
    ctx.deps.coordinator.enqueueTask(input.id)
    if (deletedCredentialIds.length > 0)
      notifyClosedTaskCredentialCleanup(ctx, input.id, deletedCredentialIds)
    return taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task)
  }

const taskTrigger: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  await assertTaskAccess(ctx.deps.db.orm, await requireResourceActor(ctx), input.id)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  const result = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      const triggeredId = await triggerRecurringOccurrence(
        tx,
        changes,
        input.id,
        Date.now(),
        author,
      )
      return { triggeredId, task: await requiredTask(tx, triggeredId ?? input.id) }
    },
  )
  if (result.triggeredId !== null) {
    // 滚动关闭的源实例也要入队：planner 只改目标态，stop 需要 coordinator 投递。
    if (result.triggeredId !== input.id) ctx.deps.coordinator.enqueueTask(input.id)
    ctx.deps.coordinator.enqueueTask(result.triggeredId)
  }
  return taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), result.task)
}

export function registerWorkflowRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'task/update': taskUpdate,
    'task/setAutoFollowUp': taskAuto,
    'task/close': taskLifecycle('close'),
    'task/reopen': taskLifecycle('reopen'),
    'task/trigger': taskTrigger,
  }))
    register(method, handler)
}
