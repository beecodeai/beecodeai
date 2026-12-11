import { and, asc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import type { CommittedChangeSet } from './committed-changes.js'
import {
  recordSessionChange,
  recordTaskChange,
  recordTaskEventChange,
} from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, sessions, taskEvents, tasks } from './db/schema.js'
import { extractMentions } from './markdown-mentions.js'
import {
  isTaskOwnerCandidate,
  type RepoReadActor,
  resolveReferencedRepoIds,
} from './repo-visibility.js'
import { RpcError } from './rpc.js'
import { enqueueSearchRefresh, isEventWithinSearchLimit } from './search/search-outbox.js'
import { recordMemoryRecallIds } from './services/memory-recall.js'
import { planSessionTargetInTransaction } from './session-planner.js'
import type { AppliedTaskAgentChange, TaskAgentSnapshot } from './task-agent-changes.js'
import { isBriefingComment } from './task-briefing.js'
import { mergeCredentialIds, resolveAuthorizableCredentialIds } from './task-credentials.js'
import { readWorkflowAction } from './workflow-labels.js'

export type Author =
  | { type: 'user'; id: number | null; taskId: null }
  | { type: 'system'; id: null; taskId: null }
  | { type: 'agent'; id: number; taskId: number }

type Base = {
  taskId: number
  at?: number
  /** 署名：这条事件由哪把程序令牌写入（人工写入不传）。授权身份仍是 author。 */
  programTokenId?: number
  /** 外部对象键（幂等）；只有 comment / reaction / workflow_action 写，系统事件与 task_created 不写。 */
  externalSourceKey?: string
}
export type TaskEventInput =
  | (Base & { type: 'task_created'; author: Author })
  | (Base & {
      type: 'agents_updated'
      author: Author
      changes: AppliedTaskAgentChange[]
      task: TaskAgentSnapshot
      /** 用户可见的一句话（删除 / 暂停的固定文案）；存在时时间线只渲染这一行。 */
      content?: string
      endReason?: 'agent_paused' | 'abandon' | 'computer_deleted'
    })
  | (Base & { type: 'task_closed'; author: Author })
  | (Base & {
      type: 'task_reopened'
      author: Author
      /** 关闭满工作目录清理窗口后重开：旧会话不再复用，恢复 Agent 时新建。 */
      resetSessions?: true
    })
  | (Base & {
      type: 'task_triggered'
      author: Author
      content?: string
      agentUpdate?: { changes: AppliedTaskAgentChange[]; task: TaskAgentSnapshot }
    })
  | (Base & {
      type: 'comment'
      author: Author
      content: string
      /** 凭证 mention 是否允许并入任务（人类作者或特权执行者，由调用方判定一次）。 */
      credentialMentionAllowed?: boolean
      /** 写入门用的 actor（评论发起人解析后的身份）；缺省视为无权限。 */
      referencedRepoActor?: RepoReadActor | null
      agentUpdate?: {
        changes: AppliedTaskAgentChange[]
        task: TaskAgentSnapshot
      }
      /** 卡正文评论携带的流程动作（proposal / acceptance / reviewer reject）。 */
      workflowAction?: string
      oldStage?: string
      newStage?: string
      /** 回复评论 / 审查退回：指向被回复或受审的事件。 */
      reactionToEventId?: number
      awaitsOwnerConfirm?: true
    })
  | (Base & { type: 'auto_follow_up' | 'pull_request_merged'; content: string })
  | (Base & { type: 'tasks_linked'; author: Author; relatedTaskId: number })
  | (Base & {
      type: 'workflow_action'
      author: Author
      content: string
      workflowAction: string
      oldStage: string
      newStage: string
      /** 凭证 mention 是否允许并入任务（人类作者或特权执行者，由调用方判定一次）。 */
      credentialMentionAllowed?: boolean
      /** 写入门用的 actor（动作发起人解析后的身份）；缺省视为无权限。 */
      referencedRepoActor?: RepoReadActor | null
      agentUpdate?: {
        changes: AppliedTaskAgentChange[]
        task: TaskAgentSnapshot
      }
    })
  | (Base & {
      type: 'child_event'
      relatedTaskId: number
      workflowAction: string
      oldStage: string
      newStage: string
      content: string
    })
  | (Base & {
      type: 'reaction'
      author: Author
      content: string
      reactionToEventId: number
      /** accept：压在被审评论上的轻信号。 */
      workflowAction?: string
      awaitsOwnerConfirm?: true
    })

export type TaskTransaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
export type LockedTask = typeof tasks.$inferSelect

const systemAuthor: Author = { type: 'system', id: null, taskId: null }

export async function lockTaskRows(tx: TaskTransaction, taskIds: number[]): Promise<LockedTask[]> {
  const orderedIds = [...new Set(taskIds)].sort((left, right) => left - right)
  if (orderedIds.length === 0) return []
  return tx
    .select()
    .from(tasks)
    .where(inArray(tasks.id, orderedIds))
    .orderBy(asc(tasks.id))
    .for('update')
}

export function taskEventAuthor(row: Record<string, unknown>): Author {
  const authorType = String(row.authorType)
  if (authorType === 'agent') {
    if (
      !Number.isInteger(row.authorId) ||
      Number(row.authorId) <= 0 ||
      !Number.isInteger(row.authorTaskId) ||
      Number(row.authorTaskId) <= 0
    )
      throw new Error('Invalid agent event author')
    return {
      type: 'agent',
      id: Number(row.authorId),
      taskId: Number(row.authorTaskId),
    }
  }
  if (authorType === 'user') {
    if (
      row.authorTaskId !== null ||
      (row.authorId !== null && (!Number.isInteger(row.authorId) || Number(row.authorId) <= 0))
    )
      throw new Error('Invalid user event author')
    return { type: 'user', id: row.authorId === null ? null : Number(row.authorId), taskId: null }
  }
  if (authorType === 'system') {
    if (row.authorId !== null || row.authorTaskId !== null)
      throw new Error(`Invalid ${authorType} event author`)
    return { type: authorType, id: null, taskId: null }
  }
  throw new Error(`Unknown task event author type: ${authorType}`)
}

/**
 * 「有 Agent 必有负责人」：本次有新 Agent 入组（assign / resume）时按顺序取第一个库候选：
 * 用户操作人 → Agent 跨任务继承来源任务负责人 → 入组 Agent 的电脑 owner。
 *
 * 落库与权限判定（confirm 等 owner 动作）共用这一处，避免「分配 Agent 与批准实施
 * 写在同一请求」时判定看到的是写入前的空负责人。
 */
export async function inferTaskOwnerOnAgentAssignment(
  tx: TaskTransaction,
  teamId: number,
  author: Author | null,
  changes: AppliedTaskAgentChange[],
): Promise<number | null> {
  const firstAssigned = changes.find(
    (
      change,
    ): change is Extract<AppliedTaskAgentChange, { action: 'assign_agent' | 'resume_agent' }> =>
      change.action === 'assign_agent' || change.action === 'resume_agent',
  )
  if (!firstAssigned) return null
  // 用户操作人优先。
  if (author?.type === 'user' && author.id !== null) {
    if (await isTaskOwnerCandidate(tx, teamId, author.id)) return author.id
  } else if (author?.type === 'agent') {
    // Agent 跨任务为子任务加入 Agent 时继承来源任务负责人。
    const [sourceTask] = await tx
      .select({ ownerUserId: tasks.ownerUserId })
      .from(tasks)
      .where(eq(tasks.id, author.taskId))
      .limit(1)
    const inheritedUserId = sourceTask?.ownerUserId == null ? null : Number(sourceTask.ownerUserId)
    if (inheritedUserId !== null && (await isTaskOwnerCandidate(tx, teamId, inheritedUserId)))
      return inheritedUserId
  }
  // 兜底：入组 Agent 的电脑 owner。
  const [owner] = await tx
    .select({ ownerUserId: computers.ownerUserId })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(eq(agents.id, firstAssigned.agentId))
    .limit(1)
  const agentOwnerUserId = owner?.ownerUserId == null ? null : Number(owner.ownerUserId)
  if (agentOwnerUserId !== null && (await isTaskOwnerCandidate(tx, teamId, agentOwnerUserId)))
    return agentOwnerUserId
  return null
}

/**
 * 写一条任务事件并同步任务行。
 *
 * `lockedTask`：调用方已在同一事务锁过、且仍是当前值的任务行。传了就不再重复加锁；
 * 只在确实持有该行锁、且之后没有别的写改过它时传，不传保持原来的加锁行为。
 */
export async function recordTaskEvent(
  tx: TaskTransaction,
  input: TaskEventInput,
  changes?: CommittedChangeSet,
  lockedTask?: LockedTask,
): Promise<number> {
  const task = lockedTask ?? (await lockTaskRows(tx, [input.taskId]))[0]
  if (!task) throw new Error(`Task not found: ${input.taskId}`)

  const author: Author =
    input.type === 'auto_follow_up' || input.type === 'pull_request_merged'
      ? systemAuthor
      : 'author' in input
        ? input.author
        : systemAuthor
  const at = input.at ?? Date.now()
  // 按列限定写入：workflowAction / oldStage / newStage 允许 comment / reaction /
  // workflow_action / child_event；reactionToEventId 只允许 reaction、reviewer 的 reject
  // comment，或带正文的 accept comment。
  const workflowFields = input as {
    workflowAction?: string
    oldStage?: string
    newStage?: string
    reactionToEventId?: number
    externalSourceKey?: string
    awaitsOwnerConfirm?: true
  }
  const carriesWorkflow =
    input.type === 'comment' ||
    input.type === 'reaction' ||
    input.type === 'workflow_action' ||
    input.type === 'child_event'
  // 幂等键只落在「一次写调用产生的那条事件」上：task_created 与系统事件不写，避免和评论抢同一把锁。
  const carriesExternalKey =
    input.type === 'comment' || input.type === 'reaction' || input.type === 'workflow_action'
  const [event] = await tx
    .insert(taskEvents)
    .values({
      taskId: input.taskId,
      type: input.type,
      authorId: author.id,
      authorType: author.type,
      authorTaskId: author.taskId,
      createdAt: at,
      content: 'content' in input ? input.content : null,
      agentChanges:
        input.type === 'agents_updated'
          ? input.changes
          : input.type === 'comment' ||
              input.type === 'workflow_action' ||
              input.type === 'task_triggered'
            ? (input.agentUpdate?.changes ?? null)
            : null,
      relatedTaskId:
        input.type === 'tasks_linked' || input.type === 'child_event' ? input.relatedTaskId : null,
      workflowAction: carriesWorkflow ? (workflowFields.workflowAction ?? null) : null,
      oldStage: carriesWorkflow ? (workflowFields.oldStage ?? null) : null,
      newStage: carriesWorkflow ? (workflowFields.newStage ?? null) : null,
      reactionToEventId:
        input.type === 'reaction'
          ? input.reactionToEventId
          : input.type === 'comment'
            ? input.workflowAction === 'reject' || input.workflowAction === 'accept'
              ? (workflowFields.reactionToEventId ?? null)
              : (input.reactionToEventId ?? null)
            : null,
      externalSourceKey: carriesExternalKey ? (workflowFields.externalSourceKey ?? null) : null,
      programTokenId: input.programTokenId ?? null,
    })
    .returning()
  if (!event) throw new Error('Task event insert returned no row')

  // 轻回复不参与搜索索引；@ / 成员自动加入 / 自动跟进活动时间也一律不处理。
  if (input.type !== 'reaction' && event.content?.trim()) {
    // 无库任务也要索引；system 团队由搜索 worker 的 teams.isSystem=false 过滤。
    if (await isEventWithinSearchLimit(tx, input.taskId, event.id))
      await enqueueSearchRefresh(tx, 'event', event.id, at)
  }

  const updates: PgUpdateSetSource<typeof tasks> = {
    lastEventId: event.id,
    updatedAt: at,
  }
  const agentTask =
    input.type === 'agents_updated'
      ? input.task
      : input.type === 'comment' ||
          input.type === 'workflow_action' ||
          input.type === 'task_triggered'
        ? input.agentUpdate?.task
        : undefined
  // 这几类事件都带 author；单独取出来做类型收窄（agentTask 为真无法收窄 input）。
  const agentChangeAuthor =
    input.type === 'agents_updated' ||
    input.type === 'comment' ||
    input.type === 'workflow_action' ||
    input.type === 'task_triggered'
      ? input.author
      : null
  if (agentTask) {
    updates.agentIds = agentTask.agentIds
    updates.pausedAgentIds = agentTask.pausedAgentIds
    updates.executorAgentId = agentTask.executorAgentId
    updates.reviewerAgentId = agentTask.reviewerAgentId
    // 换 executor 会改变特权的承接人：立即关闭特权，需负责人重新开启，
    // 避免成员换上自己的 Agent 直接继承负责人权限。
    if (agentTask.executorAgentId !== task.executorAgentId) updates.privilegedMode = false
    // 「有 Agent 必有负责人」：owner 为空且本次有新 assign/resume 时，
    // 按顺序取第一个库候选：用户操作人 → Agent 跨任务继承来源任务负责人
    // → 入组 Agent 的电脑 owner（不覆盖已有的负责人）。
    if (task.ownerUserId === null) {
      const appliedChanges =
        input.type === 'agents_updated'
          ? input.changes
          : input.type === 'comment' ||
              input.type === 'workflow_action' ||
              input.type === 'task_triggered'
            ? (input.agentUpdate?.changes ?? [])
            : []
      const inferredOwnerUserId = await inferTaskOwnerOnAgentAssignment(
        tx,
        Number(task.teamId),
        agentChangeAuthor,
        appliedChanges,
      )
      if (inferredOwnerUserId !== null) updates.ownerUserId = inferredOwnerUserId
    }
  }
  if (input.type === 'task_closed') {
    updates.status = 'closed'
    updates.closedAt = at
    updates.privilegedMode = false
  } else if (input.type === 'task_reopened') {
    const referencedAgentIds = [
      ...new Set([
        ...task.agentIds,
        ...task.pausedAgentIds,
        ...task.recurringAgentIds,
        ...(task.executorAgentId === null ? [] : [task.executorAgentId]),
        ...(task.reviewerAgentId === null ? [] : [task.reviewerAgentId]),
      ]),
    ]
    const validAgents =
      referencedAgentIds.length === 0
        ? []
        : await tx
            .select({ id: agents.id })
            .from(agents)
            .innerJoin(computers, eq(computers.id, agents.computerId))
            .where(
              and(
                inArray(agents.id, referencedAgentIds),
                isNull(agents.deletedAt),
                isNull(computers.deletedAt),
              ),
            )
    const validAgentIds = new Set(validAgents.map((agent) => agent.id))
    const recurringAgentIds = task.recurringAgentIds.filter((id) => validAgentIds.has(id))
    updates.status = 'open'
    updates.closedAt = null
    updates.privilegedMode = false
    // done 是终态；关闭后重开回到讨论，避免 workflowStage 卡在 done，
    // 让已重新打开的任务被自动跟进等终态校验永久拒绝。
    if (task.workflowStage === 'done') updates.workflowStage = 'discussing'
    updates.agentIds = []
    updates.pausedAgentIds = [...new Set([...task.pausedAgentIds, ...task.agentIds])].filter((id) =>
      validAgentIds.has(id),
    )
    updates.executorAgentId =
      task.executorAgentId !== null && validAgentIds.has(task.executorAgentId)
        ? task.executorAgentId
        : null
    updates.reviewerAgentId =
      task.reviewerAgentId !== null && validAgentIds.has(task.reviewerAgentId)
        ? task.reviewerAgentId
        : null
    updates.recurringAgentIds = recurringAgentIds
    // 非迁移策略：历史 closed 重复任务可能仍带 isRecurring=true；
    // 重开时统一归一为普通任务，避免重新进入定时调度、和继任实例双跑。
    if (task.isRecurring) {
      updates.isRecurring = false
      updates.nextRunAt = null
    }
  } else if (input.type === 'tasks_linked') {
    updates.relatedIds = task.relatedIds.includes(input.relatedTaskId)
      ? task.relatedIds
      : [...task.relatedIds, input.relatedTaskId]
  } else if (
    input.type === 'comment' ||
    input.type === 'reaction' ||
    input.type === 'workflow_action'
  ) {
    // 阶段从任意相关事件推进；child_event 只作父任务展示，绝不改父任务阶段。
    const nextStage = workflowFields.newStage
    if (nextStage !== undefined && nextStage !== null && nextStage !== task.workflowStage)
      updates.workflowStage = nextStage
    const action = workflowFields.workflowAction
    if (action === 'enter-privileged') updates.privilegedMode = true
    else if (action === 'exit-privileged' || nextStage === 'done') updates.privilegedMode = false
  } else if (input.type === 'task_triggered') {
    updates.lastTriggeredAt = at
  }

  if ((input.type === 'comment' || input.type === 'workflow_action') && input.content) {
    const mentions = extractMentions(input.content)
    // 召回：本条评论/流程动作引用了哪些记忆（只排除记忆自己的来源任务）。
    await recordMemoryRecallIds(tx, {
      ids: mentions.memoryIds,
      citingTaskId: input.taskId,
      now: at,
    })
    // 仅 user 作者的评论/流程动作声明凭证（D3）：Agent 作者的 mention 不并入声明集。
    if (input.credentialMentionAllowed === true && mentions.credentialIds.length > 0) {
      if (!input.referencedRepoActor)
        throw new RpcError('PermissionDenied', '无法解析评论发起人身份')
      const resolvedCredentialIds = await resolveAuthorizableCredentialIds(tx, {
        taskId: input.taskId,
        ids: mentions.credentialIds,
        actor: input.referencedRepoActor,
      })
      updates.credentialIds = mergeCredentialIds(task.credentialIds, resolvedCredentialIds)
    }
    // 写入门只校验"本次新增"的 id：存量 ref（含已软删的）跳过，安全性由读取侧过滤保证；
    // 否则任何读不到该库的成员转述已存在的 mention 都会整条评论 403。
    const existingRepoIds = new Set(task.referencedRepoIds.map((id) => Number(id)))
    const incomingRepoIds = mentions.repoIds.filter((id) => !existingRepoIds.has(Number(id)))
    const resolvedRepoIds = await resolveReferencedRepoIds(
      tx,
      input.referencedRepoActor ?? null,
      incomingRepoIds,
    )
    updates.referencedRepoIds = [...new Set([...task.referencedRepoIds, ...resolvedRepoIds])]
  }

  // child_event 只作父任务展示，子任务 done 不得关掉父任务的 auto-follow-up。
  const closesActivity =
    input.type === 'task_closed' ||
    (input.type !== 'child_event' && workflowFields.newStage === 'done')
  const recordsActivity =
    input.type === 'auto_follow_up' ||
    (author.type !== 'system' &&
      ['comment', 'workflow_action', 'agents_updated', 'task_closed', 'task_reopened'].includes(
        input.type,
      ))
  if (closesActivity) {
    updates.autoFollowUpLastActivityAt = null
    updates.autoFollowUpEnabled = false
  } else if (workflowFields.awaitsOwnerConfirm === true) {
    // 提案/验收被接受后停在等负责人：暂停（只清活动时间，保留开启状态）。
    updates.autoFollowUpLastActivityAt = null
  } else if (recordsActivity) {
    // 暂停期间只有人类活动、阶段变化恢复；本任务 Agent（任何角色）的评论、
    // 审查通过、阶段不变的审查退回都不解除暂停（这些事件本身会唤醒在岗会话）。
    // 从别的任务来的 Agent（父 executor / 特权 executor）照旧恢复；按「分身」判定，
    // 父/子任务可能是同一个 Agent，所以看 author.taskId 而不是 author.id。
    const authorIsTaskAgent = author.type === 'agent' && author.taskId === task.id
    const stageChanged =
      workflowFields.newStage !== undefined &&
      workflowFields.newStage !== null &&
      workflowFields.newStage !== task.workflowStage
    const resumesPausedFollowUp =
      author.type === 'user' || stageChanged || (author.type === 'agent' && !authorIsTaskAgent)
    updates.autoFollowUpLastActivityAt = resumesPausedFollowUp
      ? sql`CASE WHEN ${tasks.autoFollowUpEnabled} THEN ${at} ELSE ${tasks.autoFollowUpLastActivityAt} END`
      : sql`CASE WHEN ${tasks.autoFollowUpEnabled} AND ${tasks.autoFollowUpLastActivityAt} IS NOT NULL THEN ${at} ELSE ${tasks.autoFollowUpLastActivityAt} END`
  }

  const [updated] = await tx
    .update(tasks)
    .set(updates)
    .where(eq(tasks.id, input.taskId))
    .returning()
  if (!updated) throw new Error(`Task not found: ${input.taskId}`)
  if (changes) {
    recordTaskChange(changes, input.type === 'task_created' ? 'created' : 'updated', updated)
    recordTaskEventChange(changes, event)
  }
  // 纯记账事件不触发会话规划（不代表有新工作）：
  // - tasks_linked：跨任务反链，没有任何 wake 路径；
  // - 轻回复：reaction 且没有 workflowAction，43590 的“全量广播”只 wake 已有 active 会话。
  // 特权开关不在此列：Agent 必须知道权限变化，没有会话时要建出来投递。
  const noSessionPlanning =
    input.type === 'tasks_linked' ||
    (input.type === 'reaction' && workflowFields.workflowAction === undefined)
  if (!noSessionPlanning)
    await planSessionTargetInTransaction(
      tx,
      input.taskId,
      at,
      input.type === 'task_closed' || input.type === 'task_reopened'
        ? { endReason: 'task_lifecycle' }
        : input.type === 'agents_updated' || agentTask
          ? {
              endReason:
                input.type === 'agents_updated'
                  ? (input.endReason ?? 'agent_paused')
                  : 'agent_paused',
            }
          : undefined,
      changes,
      updated,
    )
  // 关闭满工作目录清理窗口后重开：把可复用会话标记为 abandon，planner 不再复用，
  // 恢复 Agent 时自动新建会话。放在 planner 之后：先把仍在活动的会话正常收口，
  // 再统一改写成重置原因，避免 planner 用 task_lifecycle 覆盖掉重置标记。
  if (input.type === 'task_reopened' && input.resetSessions === true) {
    const reset = await tx
      .update(sessions)
      .set({ desiredReason: 'abandon', updatedAt: at })
      .where(
        and(
          eq(sessions.taskId, input.taskId),
          eq(sessions.desiredState, 'ended'),
          or(
            isNull(sessions.desiredReason),
            notInArray(sessions.desiredReason, ['abandon', 'computer_deleted']),
          ),
        ),
      )
      .returning()
    if (changes) {
      for (const row of reset) recordSessionChange(changes, 'updated', row)
    }
  }
  return event.id
}

const eventTypes = new Set([
  'task_created',
  'agents_updated',
  'task_closed',
  'task_reopened',
  'comment',
  'auto_follow_up',
  'pull_request_merged',
  'tasks_linked',
  'workflow_action',
  'task_triggered',
  'child_event',
  'reaction',
])
/**
 * 任务创建事件正文的读时投影。
 *
 * task_created.content 不是创建时快照，而是任务行当前描述；空/空白描述不注入。
 * 两个读取入口（task/getEvents、daemon/session/taskEventsCatchUp）共用这一处规则；
 * 调用方只在当前页含 task_created 时读一次任务行。
 */
export function taskCreatedContentRow<T extends { type: string }>(
  row: T,
  description: string | null | undefined,
): T & { content?: string } {
  if (row.type !== 'task_created' || !description?.trim()) return row
  return { ...row, content: description }
}

export function taskEventRow(row: Record<string, unknown>): Record<string, unknown> {
  const type = String(row.type)
  if (!eventTypes.has(type)) throw new Error(`Unknown task event type: ${type}`)
  const author = taskEventAuthor(row)
  const agentChanges =
    row.agentChanges === null
      ? null
      : typeof row.agentChanges === 'string'
        ? (JSON.parse(row.agentChanges) as unknown[])
        : row.agentChanges
  const workflowAction = readWorkflowAction(
    type,
    row.workflowAction === null || row.workflowAction === undefined
      ? null
      : String(row.workflowAction),
  )
  // 旧 workflow_action 的指针读取时置空；新 comment(reviewer reject) / reaction(accept) 保留。
  const reactionToEventId =
    type === 'workflow_action' ||
    row.reactionToEventId === null ||
    row.reactionToEventId === undefined
      ? null
      : Number(row.reactionToEventId)
  const programTokenId =
    row.programTokenId === null || row.programTokenId === undefined
      ? null
      : Number(row.programTokenId)
  const authorType = programTokenId === null ? author.type : 'programToken'
  const content = row.content === null ? null : String(row.content)
  return {
    id: Number(row.id),
    taskId: Number(row.taskId),
    type,
    // 署名：库里作者始终是用户（授权身份）；读投影按 programTokenId 变成"程序令牌"。
    authorId: programTokenId ?? author.id,
    authorType,
    authorTaskId: programTokenId === null ? author.taskId : null,
    ...(programTokenId === null ? {} : { programTokenId }),
    createdAt: Number(row.createdAt),
    ...(content === null ? {} : { content }),
    // 呈报判定只有一个来源：Agent 发的、正文直接 @ 用户的评论。
    ...(isBriefingComment({ type, authorType, content }) ? { briefing: true } : {}),
    ...(agentChanges === null
      ? {}
      : type === 'comment' || type === 'workflow_action' || type === 'task_triggered'
        ? { agentChanges }
        : { changes: agentChanges }),
    ...(row.relatedTaskId === null ? {} : { relatedTaskId: Number(row.relatedTaskId) }),
    ...(row.externalSourceKey === null || row.externalSourceKey === undefined
      ? {}
      : { externalSourceKey: String(row.externalSourceKey) }),
    ...(workflowAction === null ? {} : { workflowAction }),
    ...(row.oldStage === null ? {} : { oldStage: String(row.oldStage) }),
    ...(row.newStage === null ? {} : { newStage: String(row.newStage) }),
    ...(reactionToEventId === null ? {} : { reactionToEventId }),
  }
}
