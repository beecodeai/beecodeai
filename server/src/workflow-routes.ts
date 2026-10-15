import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { assertActiveAgentIds } from './active-agents.js'
import {
  IdSchema,
  markdownLinkText,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  repoCredentialIdsMap,
} from './business-shared.js'
import { type CommittedChangeSet, recordTaskChange } from './committed-changes.js'
import { repos, tasks } from './db/schema.js'
import { extractMentions } from './markdown-mentions.js'
import { isPrivilegedExecutorTask } from './privileged-executor.js'
import { recurringCursor } from './recurrence.js'
import { closeTaskAndChainRecurring, triggerRecurringOccurrence } from './recurring-task.js'
import {
  canUseRepo,
  type RepoReadActor,
  repoMemberUserIds,
  resolveReferencedRepoIds,
} from './repo-visibility.js'
import {
  isParentExecutorOf,
  isPrivilegedExecutor as isPrivilegedExecutorByOrm,
  resolveRequestAuthor,
} from './request-author-context.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { enqueueSearchRefresh } from './search/search-outbox.js'
import type { AppliedTaskAgentChange, TaskAgentSnapshot } from './task-agent-changes.js'
import { assertAllowedTaskAgentIds, taskUserSnapshot } from './task-collaboration.js'
import {
  clearRemovedTaskScopedCredentials,
  deleteTaskCredentials,
  resolveTaskCredentialIds,
} from './task-credentials.js'
import {
  type Author,
  type LockedTask,
  lockTaskRows,
  recordTaskEvent,
  type TaskTransaction,
} from './task-events.js'
import { applyRepoChange } from './task-repo-change.js'
import { type WorkflowAction, workflowActionLabel, workflowStageLabel } from './workflow-labels.js'

const workflow: Record<
  Exclude<WorkflowAction, 'enter-privileged' | 'exit-privileged'>,
  {
    from: string[]
    to: string
    actor: 'human' | 'executor' | 'reviewer' | 'human-or-reviewer'
  }
> = {
  'approve-proposal': { from: ['discussing'], to: 'developing', actor: 'human' },
  'request-review': {
    from: ['developing'],
    to: 'reviewing',
    actor: 'executor',
  },
  'request-changes': {
    from: ['reviewing'],
    to: 'developing',
    actor: 'reviewer',
  },
  'approve-for-acceptance': {
    from: ['reviewing', 'acceptance'],
    to: 'acceptance',
    actor: 'reviewer',
  },
  reject: {
    from: ['acceptance'],
    to: 'developing',
    actor: 'human-or-reviewer',
  },
  accept: { from: ['acceptance'], to: 'done', actor: 'human' },
  rediscuss: {
    from: ['developing', 'reviewing', 'acceptance', 'done'],
    to: 'discussing',
    actor: 'human-or-reviewer',
  },
  end: {
    from: ['discussing', 'developing', 'reviewing', 'acceptance'],
    to: 'done',
    actor: 'human',
  },
}

function isPrivilegedExecutor(task: LockedTask, author: Author): boolean {
  return author.type === 'agent' && isPrivilegedExecutorTask(task, author.id)
}

function isActiveRole(task: LockedTask, author: Author, role: 'executor' | 'reviewer'): boolean {
  if (author.type !== 'agent' || author.taskId !== task.id || task.status !== 'open') return false
  const roleAgentId = role === 'executor' ? task.executorAgentId : task.reviewerAgentId
  return roleAgentId === author.id && task.agentIds.includes(author.id)
}

export interface AppliedWorkflow {
  eventId: number
  /** 本次实际写入 child_event 的父任务 id；父 executor 自执 / 特权动作 / 无父任务时为 null。 */
  childEventParentTaskId: number | null
}

export async function applyWorkflow(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  action: WorkflowAction,
  content: string,
  author: Author,
  taskSnapshot?: LockedTask,
  authorTaskSnapshot?: LockedTask,
  agentUpdate?: {
    changes: AppliedTaskAgentChange[]
    task: TaskAgentSnapshot
  },
  /** 写入门用的 actor（流程动作发起人解析后的身份）；缺省视为无权限。 */
  repoReadActor?: RepoReadActor | null,
): Promise<AppliedWorkflow> {
  const task = taskSnapshot ?? (await lockTaskRows(tx, [taskId]))[0]
  if (!task) objectNotFound('task', taskId)
  const bossEquivalent =
    author.type === 'user' || isPrivilegedExecutor(authorTaskSnapshot ?? task, author)
  const parentDelegated = isParentExecutorOf(author, authorTaskSnapshot, task)
  if (action === 'enter-privileged' || action === 'exit-privileged') {
    // 特权的权限来源是任务负责人；开启只允许负责人本人，禁止成员或 Agent 开启后把它控制的
    // Agent 转授成负责人权限。关闭仍允许负责人与 privileged executor。
    const ownerUserId = task.ownerUserId === null ? null : Number(task.ownerUserId)
    const allowed =
      action === 'enter-privileged'
        ? author.type === 'user' && author.id !== null && author.id === ownerUserId
        : bossEquivalent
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
        taskId,
        type: 'workflow_action',
        workflowAction: action,
        oldStage: task.workflowStage,
        newStage: task.workflowStage,
        content,
        author,
        referencedRepoActor: repoReadActor ?? null,
        ...(agentUpdate ? { agentUpdate } : {}),
      },
      changes,
    )
    return { eventId, childEventParentTaskId: null }
  }
  const rule = workflow[action]
  if (!rule?.from.includes(task.workflowStage)) {
    const message =
      action === 'request-changes' && task.workflowStage === 'acceptance'
        ? '当前 Workflow 阶段不能执行 request-changes: acceptance；Reviewer 发现 blocking 时应执行 reject'
        : '当前流程阶段不允许该动作'
    throw new RpcError('InvalidWorkflowTransition', message)
  }
  const allowed =
    ((bossEquivalent || parentDelegated) && ['human', 'human-or-reviewer'].includes(rule.actor)) ||
    (rule.actor === 'executor'
      ? isActiveRole(task, author, 'executor')
      : rule.actor === 'reviewer' || rule.actor === 'human-or-reviewer'
        ? isActiveRole(task, author, 'reviewer')
        : false)
  if (!allowed) throw new RpcError('PermissionDenied', '没有执行该流程动作的权限')
  const eventId = await recordTaskEvent(
    tx,
    {
      taskId,
      type: 'workflow_action',
      workflowAction: action,
      oldStage: task.workflowStage,
      newStage: rule.to,
      content,
      author,
      referencedRepoActor: repoReadActor ?? null,
      ...(agentUpdate ? { agentUpdate } : {}),
    },
    changes,
  )
  const parentTaskId = task.parentTaskId
  const isParentAuthor = author.type === 'agent' && author.taskId === parentTaskId
  let childEventParentTaskId: number | null = null
  if (parentTaskId !== null && !isParentAuthor) {
    // 写父任务事件前把父/子两行按 id 升序预锁，避免反向锁序死锁。
    await lockTaskRows(tx, [task.id, parentTaskId])
    await recordTaskEvent(
      tx,
      {
        taskId: parentTaskId,
        type: 'child_event',
        relatedTaskId: task.id,
        workflowAction: action,
        oldStage: task.workflowStage,
        newStage: rule.to,
        content: `[子任务「${markdownLinkText(task.title)}」${workflowActionLabel(action)}：${workflowStageLabel(task.workflowStage)} → ${workflowStageLabel(rule.to)}](mention://taskevent/${task.id}/${eventId})`,
      },
      changes,
    )
    childEventParentTaskId = parentTaskId
  }
  return { eventId, childEventParentTaskId }
}

async function requiredTask(tx: TaskTransaction, taskId: number): Promise<LockedTask> {
  const task = (await lockTaskRows(tx, [taskId]))[0]
  if (!task) objectNotFound('task', taskId)
  return task
}

/** 描述与重复设置只在「待办」时可改：任务开放且没有任何 Agent（含已暂停）。 */
function isDescriptionEditable(task: LockedTask): boolean {
  return task.status === 'open' && task.agentIds.length === 0 && task.pausedAgentIds.length === 0
}

const taskUpdate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      id: z.number().int().positive(),
      repoId: IdSchema.optional(),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
      credentialIds: z.array(IdSchema).optional(),
    }),
    raw,
  )
  const actor = await requireResourceActor(ctx)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  await assertTaskAccess(ctx.deps.db.orm, actor, input.id)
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
      // 凭证是能力不是定义：开放任务（含进行中）可增删（仅 user），已关闭与其它定义一起锁。
      if (input.credentialIds !== undefined) {
        if (author.type !== 'user')
          throw new RpcError('PermissionDenied', '只有用户可以修改任务凭证')
        if (current.status !== 'open')
          throw new RpcError('InvalidParams', '任务已关闭，任务凭证不可修改')
      }
      // 换库与标题/描述/重复设置同事务：任一失败一起回滚。仅「从未开始」的任务可换库。
      if (input.repoId !== undefined && input.repoId !== current.repoId)
        await applyRepoChange(tx, actor, current, input.repoId)
      // 描述确有变化且任务不是「待办」时拒绝：运行中（有 Agent）或已关闭都锁定。
      if (
        input.description !== undefined &&
        input.description !== current.description &&
        !isDescriptionEditable(current)
      ) {
        throw new RpcError(
          'InvalidParams',
          current.status === 'open'
            ? '任务已开始运行，描述不可修改；如需变更请在任务评论中说明'
            : '任务已关闭，描述不可修改',
        )
      }
      // 标题只在任务关闭后锁定；开放任务（含进行中）保持可改。
      if (input.title !== undefined && input.title !== current.title && current.status !== 'open') {
        throw new RpcError('InvalidParams', '任务已关闭，标题不可修改')
      }
      const recurringChanged =
        input.isRecurring !== undefined ||
        input.recurrenceRule !== undefined ||
        input.dtstart !== undefined ||
        input.recurringAgentIds !== undefined
      // 重复设置只在「待办」时可改：运行中（有 Agent）或已关闭都锁定。
      if (recurringChanged && !isDescriptionEditable(current)) {
        throw new RpcError(
          'InvalidParams',
          current.status === 'open'
            ? '任务已开始运行，重复任务设置不可修改'
            : '任务已关闭，重复任务设置不可修改',
        )
      }
      const isRecurring = input.isRecurring ?? current.isRecurring
      const recurrenceRule = isRecurring
        ? input.recurrenceRule === undefined
          ? current.recurrenceRule
          : input.recurrenceRule
        : null
      const dtstart = isRecurring
        ? input.dtstart === undefined
          ? current.dtstart
          : input.dtstart
        : null
      const recurring = recurringChanged
        ? {
            isRecurring,
            recurrenceRule,
            dtstart,
            recurringAgentIds: isRecurring
              ? [...new Set(input.recurringAgentIds ?? current.recurringAgentIds)]
              : [],
            nextRunAt: recurringCursor({ enabled: isRecurring, recurrenceRule, dtstart }),
          }
        : null
      if (recurring) {
        await assertActiveAgentIds(tx, recurring.recurringAgentIds)
        await assertAllowedTaskAgentIds(tx, {
          actor,
          // repo 在同一次保存内变更时，候选按变更后的库判定（v2 §6）。
          repoId: input.repoId ?? current.repoId,
          // 存量 recurringAgentIds 允许保留（不因历史值不再属于候选而挡住周期编辑），
          // 新增值仍受候选集限制。
          memberIds: [...current.agentIds, ...current.pausedAgentIds, ...current.recurringAgentIds],
          agentIds: recurring.recurringAgentIds,
        })
      }
      const repoChanged = input.repoId !== undefined && input.repoId !== current.repoId
      let nextCredentialIds: number[] | undefined
      if (input.credentialIds !== undefined)
        nextCredentialIds = await resolveTaskCredentialIds(tx, input.id, input.credentialIds)
      else if (repoChanged && input.repoId !== undefined)
        nextCredentialIds = (await repoCredentialIdsMap(tx, [input.repoId])).get(input.repoId) ?? []
      if (nextCredentialIds !== undefined) {
        // 只清「被移除的本任务临时凭证」；库 / 个人凭证 id 即使出现在差集里也不会命中。
        const removed = numberArray(current.credentialIds).filter(
          (id) => !nextCredentialIds!.includes(Number(id)),
        )
        await clearRemovedTaskScopedCredentials(tx, input.id, removed, Date.now())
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
      const [task] = await tx
        .update(tasks)
        .set({
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(recurring ?? {}),
          ...(nextCredentialIds === undefined ? {} : { credentialIds: nextCredentialIds }),
          ...(nextReferencedRepoIds === undefined
            ? {}
            : { referencedRepoIds: nextReferencedRepoIds }),
          updatedAt: Date.now(),
        })
        .where(eq(tasks.id, input.id))
        .returning()
      if (!task) objectNotFound('task', input.id)
      if (
        (input.title !== undefined && input.title !== current.title) ||
        (input.description !== undefined && input.description !== current.description)
      )
        await enqueueSearchRefresh(tx, 'task', task.id, task.updatedAt)
      recordTaskChange(changes, 'updated', task)
      return task
    },
  )
  ctx.deps.coordinator.wakeTask(input.id)
  return taskUserSnapshot(ctx.deps.db.orm, ctx.humanPrincipal?.userId ?? null, updated)
}

const taskAuto: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), enabled: z.boolean() }), raw)
  await assertTaskAccess(ctx.deps.db.orm, await requireResourceActor(ctx), input.id)
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const current = await requiredTask(tx, input.id)
    if (input.enabled && (current.status === 'closed' || current.workflowStage === 'done'))
      throw new RpcError('InvalidParams', '任务已完成或已关闭，无法开启自动跟进')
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
  return taskUserSnapshot(ctx.deps.db.orm, ctx.humanPrincipal?.userId ?? null, task)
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
    const task = await ctx.deps.committedChanges.transaction(
      ctx.deps.db.orm,
      async (tx, changes) => {
        const current = await requiredTask(tx, input.id)
        // 软删当前库：仅「原 owner/成员或超管」保留既有 RepoDeleted；其余走原授权块 → 403
        if (kind === 'reopen') {
          const [repo] = await tx
            .select({ deletedAt: repos.deletedAt })
            .from(repos)
            .where(eq(repos.id, current.repoId))
            .limit(1)
          if (!repo || repo.deletedAt !== null) {
            const memberIds = await repoMemberUserIds(tx, current.repoId)
            if (actor.isSuperAdmin || (author.type === 'user' && memberIds.has(actor.userId)))
              throw new RpcError('RepoDeleted', '该代码库已删除，请先更换代码库后再重开')
          }
        }
        // 关闭/重开：用户成员 / 父 executor（不受成员限制）/ 特权 executor（受 owner 上限）/ 超管。
        if (!actor.isSuperAdmin) {
          let allowed = false
          if (author.type === 'user') {
            allowed = await canUseRepo(tx, actor, Number(current.repoId))
          } else {
            const authorTask =
              author.taskId === null ? undefined : (await lockTaskRows(tx, [author.taskId]))[0]
            if (isParentExecutorOf(author, authorTask, current)) allowed = true
            else if (
              (await canUseRepo(tx, actor, Number(current.repoId))) &&
              (await isPrivilegedExecutorByOrm(ctx.deps.db.orm, author))
            )
              allowed = true
          }
          if (!allowed) throw new RpcError('PermissionDenied', '没有执行该流程动作的权限')
        }
        if (kind === 'reopen') {
          const [repo] = await tx
            .select({ deletedAt: repos.deletedAt })
            .from(repos)
            .where(eq(repos.id, current.repoId))
            .limit(1)
          if (!repo || repo.deletedAt !== null)
            throw new RpcError('RepoDeleted', '该代码库已删除，请先更换代码库后再重开')
        }
        const at = Date.now()
        if (kind === 'close') {
          await deleteTaskCredentials(tx, input.id, at)
          await closeTaskAndChainRecurring(
            tx,
            changes,
            input.id,
            at,
            author,
            input.permanent === true,
          )
        } else {
          await recordTaskEvent(
            tx,
            { taskId: input.id, type: 'task_reopened', author, at },
            changes,
          )
        }
        return requiredTask(tx, input.id)
      },
    )
    ctx.deps.coordinator.enqueueTask(input.id)
    return taskUserSnapshot(ctx.deps.db.orm, ctx.humanPrincipal?.userId ?? null, task)
  }

export async function linkTasks(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  relatedTaskId: number,
  author: Author,
): Promise<void> {
  const locked = await lockTaskRows(tx, [taskId, relatedTaskId])
  const byId = new Map(locked.map((task) => [task.id, task]))
  for (const id of [...new Set([taskId, relatedTaskId])])
    if (!byId.has(id)) objectNotFound('task', id)
  for (const id of [...byId.keys()].sort((left, right) => left - right)) {
    const task = byId.get(id)
    if (!task) throw new Error(`Task not found after lock: ${id}`)
    const targetId = id === taskId ? relatedTaskId : taskId
    if (!task.relatedIds.includes(targetId))
      await recordTaskEvent(
        tx,
        { taskId: id, type: 'tasks_linked', relatedTaskId: targetId, author },
        changes,
      )
  }
}

const taskLink: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      id: z.number().int().positive(),
      relatedId: z.number().int().positive(),
    }),
    raw,
  )
  await assertTaskAccess(ctx.deps.db.orm, await requireResourceActor(ctx), input.id)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, (tx, changes) =>
    linkTasks(tx, changes, input.id, input.relatedId, author),
  )
  ctx.deps.coordinator.wakeTask(input.id)
  ctx.deps.coordinator.wakeTask(input.relatedId)
  return { linked: true }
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
  if (result.triggeredId !== null) ctx.deps.coordinator.enqueueTask(result.triggeredId)
  return taskUserSnapshot(ctx.deps.db.orm, ctx.humanPrincipal?.userId ?? null, result.task)
}

export function registerWorkflowRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'task/update': taskUpdate,
    'task/setAutoFollowUp': taskAuto,
    'task/close': taskLifecycle('close'),
    'task/reopen': taskLifecycle('reopen'),
    'task/link': taskLink,
    'task/trigger': taskTrigger,
  }))
    register(method, handler)
}
