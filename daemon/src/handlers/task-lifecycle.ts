/**
 * Task Lifecycle — close / reopen / updateStage / link
 *
 * 包含内部 helper 函数：buildCloseEvent
 */
import { parseInbound } from '../api-helpers'
import { listAgentsByIds } from '../db/agents'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { getStage } from '../db/stages'
import { getTask, updateTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import {
  TaskCloseParamsSchema,
  TaskLinkParamsSchema,
  TaskReopenParamsSchema,
  TaskUpdateStageParamsSchema,
} from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { deliverMessageToExternalAgents } from '../services/message-delivery'
import { planAgentChanges, type RequestedTaskAgentChange } from '../services/task-agent-changes'
import { getTaskSessionCoordinator } from '../services/task-session-coordinator'
import { assertTaskStorageCanCreate } from '../services/task-storage-capacity'
import { filterExistingAgents } from '../utils/agent-validators'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'
import { broadcastTaskCreated, broadcastTaskEvent, broadcastTaskUpdated } from './broadcast'
import { handleTaskEvent, handleTaskEventSync } from './task-event'
import { createNextRecurringInstance } from './task-recurring'

export const handleTaskClose: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/close', TaskCloseParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  const isPermanent = params.permanent === true

  // 1. 事件写入（task_closed + 链式创建）包在一个事务内，保证原子性
  // description 在事务外收集，避免跨连接读问题
  const createdAt = Date.now()
  const closeEvent = buildCloseEvent(params, createdAt)
  const eventsToBroadcast: TaskEvent[] = [closeEvent]
  const shouldChain = task.is_recurring && !isPermanent

  const result = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb // drizzle tx 类型缺少 $client，实际可用
    const closeEventWithId = handleTaskEventSync(closeEvent, txa)
    // 用返回的事件（含自增 id）替换原事件用于后续广播
    const idx = eventsToBroadcast.indexOf(closeEvent)
    if (idx !== -1) eventsToBroadcast[idx] = closeEventWithId

    // 永久关闭：清除 is_recurring + next_run_at，保留其他 recurring 字段便于后续复用
    if (isPermanent && task.is_recurring) {
      updateTask(txa, params.id, {
        isRecurring: false,
        nextRunAt: null,
      })
    }

    const chainedTask = shouldChain
      ? createNextRecurringInstance(txa, task, closeEvent, eventsToBroadcast)
      : undefined
    const updatedTask = getTask(txa, params.id)!

    return { chainedTask, updatedTask }
  })

  const sessionSync = getTaskSessionCoordinator(ctx.registry).onTaskEventsCommitted(
    eventsToBroadcast,
  )
  // 2. 事务提交后统一广播
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  if (result.chainedTask) {
    broadcastTaskCreated(TaskRowSchema.parse(result.chainedTask))
  }

  // 4. 广播 task.updated 全局通知（客户端感知 status 变化，用于 reopen 自动订阅）
  broadcastTaskUpdated(TaskRowSchema.parse(result.updatedTask))
  await sessionSync

  // 注：task 数据（workdirs/credentials/sessions）不在 close 时清理，
  // 由 TTL 清理器（task-data-cleaner）按 closed_at + TTL 统一删除整个 tasks/{taskId}。

  return TaskRowSchema.parse(result.updatedTask)
}

/** 构造 task_closed 事件 */
function buildCloseEvent(
  params: {
    id: string
    author_id: string | null
    author_type: 'human' | 'agent' | 'system'
    author_task_id?: string | null
  },
  createdAt: number,
): TaskEvent {
  return {
    id: 0,
    task_id: params.id,
    type: 'task_closed',
    author_id: params.author_id,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    created_at: createdAt,
  }
}

export const handleTaskReopen: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/reopen', TaskReopenParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  // 已 open 的任务无需 reopen，直接返回（防止网络重试误清 agents）
  if (task.status === 'open') {
    return TaskRowSchema.parse(task)
  }

  const createdAt = Date.now()
  const reopenEvent: TaskEvent = {
    id: 0,
    task_id: params.id,
    type: 'task_reopened',
    author_id: params.author_id,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    created_at: createdAt,
  }
  const eventsToBroadcast: TaskEvent[] = [reopenEvent]
  const updatedTask = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    eventsToBroadcast[0] = handleTaskEventSync(reopenEvent, txa)
    const activePauses = task.agent_ids.map((agent_id) => ({
      action: 'pause_agent' as const,
      agent_id,
    }))
    if (activePauses.length > 0) {
      const plan = planAgentChanges(task, activePauses)
      const agentsEvent: TaskEvent = {
        id: 0,
        task_id: params.id,
        type: 'agents_updated',
        author_id: params.author_id,
        author_type: params.author_type,
        author_task_id: params.author_task_id ?? null,
        created_at: createdAt + 1,
        changes: plan.changes,
      }
      eventsToBroadcast.push(handleTaskEventSync(agentsEvent, txa))
    }
    return getTask(txa, params.id)!
  })
  const sessionSync = getTaskSessionCoordinator(ctx.registry).onTaskEventsCommitted(
    eventsToBroadcast,
  )
  for (const event of eventsToBroadcast) broadcastTaskEvent(event)
  // 广播 task.updated 全局通知，让客户端感知 reopen 并自动重新订阅
  broadcastTaskUpdated(TaskRowSchema.parse(updatedTask))
  await sessionSync
  return TaskRowSchema.parse(updatedTask)
}

/**
 * 关联 Task
 */
export const handleTaskLink: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/link', TaskLinkParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }
  const relatedTask = getTask(db, params.related_task_id)
  if (!relatedTask) {
    throw new RpcError('TaskNotFound', `关联任务 "${params.related_task_id}" 不存在`)
  }

  const event: TaskEvent = {
    id: 0,
    task_id: params.id,
    type: 'tasks_linked',
    author_id: params.author_id,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    created_at: Date.now(),
    related_task_id: params.related_task_id,
  }
  await handleTaskEvent(event)

  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}

/**
 * 更新 Task 阶段（stage）+ 自动化触发
 *
 * 1. 校验 stage 是否存在（null 表示清除阶段，设为未设置状态）
 * 2. 权限校验：boss_only 阶段只允许 human 切换
 * 3. 发射 stage_changed 事件
 * 4. 如果目标 stage 有 auto_comment，自动创建 comment 事件（system 类型）
 * 5. 如果目标 stage 有 mentioned_agent_ids，自动分配未分配的 agent
 */
export const handleTaskUpdateStage: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/updateStage', TaskUpdateStageParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  // 阶段未变更时跳过
  if (task.stage === params.stage) {
    return TaskRowSchema.parse(task)
  }

  // 查询 + 校验 stage（null 表示清除阶段，跳过存在性校验）
  let stageRow: ReturnType<typeof getStage>
  if (params.stage !== null) {
    stageRow = getStage(db, params.stage)
    if (!stageRow) {
      throw new RpcError('StageNotFound', `阶段 "${params.stage}" 不存在`)
    }

    // 权限校验：boss_only 阶段只允许 human 切换
    if (stageRow.boss_only && params.author_type === 'agent') {
      throw new RpcError('PermissionDenied', `阶段 "${params.stage}" 只能由 Boss 切换`)
    }
  }

  const createdAt = Date.now()

  // 确定 content：优先使用 params.comment，其次使用 stage 的 auto_comment
  const content = params.comment ?? stageRow?.auto_comment

  // 1. 发射 stage_changed 事件（显式评论和 auto_comment 中的 mention 都参与路由）
  const mentionedAgentIds = filterExistingAgents(
    db,
    [
      ...new Set([
        ...(stageRow?.mentioned_agent_ids ?? []),
        ...(content ? extractMentionedAgentIds(content) : []),
      ]),
    ],
    'task-lifecycle',
  )
  const mentionedAgents = listAgentsByIds(db, mentionedAgentIds)
  const externalMentionedAgents = mentionedAgents.filter(
    (agent) => agent.message_delivery_mode === 'external',
  )
  const externalAgents = externalMentionedAgents.filter((agent) =>
    Boolean(agent.message_delivery_script),
  )
  const externalAgentIds = new Set(externalMentionedAgents.map((agent) => agent.id))
  const agentChanges: RequestedTaskAgentChange[] = []
  for (const agent_id of mentionedAgentIds.filter((id) => !externalAgentIds.has(id))) {
    if (task.agent_ids.includes(agent_id)) continue
    agentChanges.push(
      task.paused_agent_ids.includes(agent_id)
        ? { action: 'resume_agent', agent_id }
        : { action: 'assign_agent', agent_id },
    )
  }

  const event: TaskEvent = {
    id: 0,
    task_id: params.id,
    type: 'stage_changed',
    author_id: params.author_id,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    created_at: createdAt,
    old_stage: task.stage,
    new_stage: params.stage,
    ...(content ? { content } : {}),
  }
  const plan = agentChanges.length > 0 ? planAgentChanges(task, agentChanges) : undefined
  let committedStageEvent: TaskEvent
  if (plan && plan.changes.length > 0) {
    if (plan.changes.some((change) => change.action === 'assign_agent')) {
      await assertTaskStorageCanCreate(db, params.id)
    }
    const eventsToBroadcast = db.transaction((tx) => {
      const txa = tx as unknown as DrizzleDb
      const committedStage = handleTaskEventSync(event, txa)
      const committedAgents = handleTaskEventSync(
        {
          id: 0,
          task_id: params.id,
          type: 'agents_updated',
          author_id: params.author_id,
          author_type: params.author_type,
          author_task_id: params.author_task_id ?? null,
          created_at: createdAt + 1,
          changes: plan.changes,
        },
        txa,
      )
      return [committedStage, committedAgents]
    })
    const sessionSync = getTaskSessionCoordinator(ctx.registry).onTaskEventsCommitted(
      eventsToBroadcast,
    )
    committedStageEvent = eventsToBroadcast[0]
    for (const committedEvent of eventsToBroadcast) broadcastTaskEvent(committedEvent)
    await sessionSync
  } else {
    committedStageEvent = await handleTaskEvent(event, { registry: ctx.registry })
  }

  if (content && externalAgents.length > 0) {
    deliverMessageToExternalAgents(
      {
        id: committedStageEvent.id,
        task_id: committedStageEvent.task_id,
        author_id: committedStageEvent.author_id,
        created_at: committedStageEvent.created_at,
        content,
      },
      task,
      externalAgents,
      'task-lifecycle',
    )
  }

  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}
