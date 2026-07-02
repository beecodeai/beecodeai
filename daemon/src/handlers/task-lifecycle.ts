/**
 * Task Lifecycle — close / reopen / updateStage / link
 *
 * 包含内部 helper 函数：closeTaskSessions、buildCloseEvent
 */
import { parseInbound } from '../api-helpers'
import { getAgent } from '../db/agents'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { closeSession, listUnfinishedSessions } from '../db/sessions'
import { getStage } from '../db/stages'
import { getTask, updateTask } from '../db/tasks'
import type { HandlerCtx, RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import {
  TaskCloseParamsSchema,
  TaskLinkParamsSchema,
  TaskReopenParamsSchema,
  TaskUpdateStageParamsSchema,
} from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { ensureAgentSessionsStarted } from '../services/session-service'
import { toSessionRowOut } from '../services/session-status'
import { broadcastSessionUpdated, broadcastTaskCreated, broadcastTaskEvent } from './broadcast'
import { handleTaskEvent, handleTaskEventSync, listTaskEvents } from './task-event'
import { createNextRecurringInstance } from './task-recurring'

export const handleTaskClose: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/close', TaskCloseParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  const isPermanent = params.permanent === true

  // 1. 关闭所有关联的未结束 session（涉及 registry 异步操作，放事务外）
  await closeTaskSessions(ctx, db, params.id)

  // 2. 事件写入（task_closed + 链式创建）包在一个事务内，保证原子性
  // description 在事务外收集，避免跨连接读问题
  const createdAt = Date.now()
  const closeEvent = buildCloseEvent(params, createdAt)
  const eventsToBroadcast: TaskEvent[] = [closeEvent]
  const shouldChain = task.is_recurring && !isPermanent
  const description = shouldChain ? collectUserCommentsBeforeAgent(params.id) : undefined

  const newTask = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb // drizzle tx 类型缺少 $client，实际可用
    handleTaskEventSync(closeEvent, txa)

    // 永久关闭：清除 is_recurring + next_run_at，保留其他 recurring 字段便于后续复用
    if (isPermanent && task.is_recurring) {
      updateTask(txa, params.id, {
        isRecurring: false,
        nextRunAt: null,
      })
    }

    return shouldChain
      ? createNextRecurringInstance(txa, task, closeEvent, description, eventsToBroadcast)
      : undefined
  })

  // 3. 事务提交后统一广播
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  if (newTask) {
    broadcastTaskCreated(TaskRowSchema.parse(newTask))
  }

  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}

/**
 * 关闭 task 关联的所有未结束 session。
 * 涉及 registry 异步操作，放事务外执行。
 */
async function closeTaskSessions(ctx: HandlerCtx, db: DrizzleDb, taskId: string): Promise<void> {
  const unfinishedSessions = listUnfinishedSessions(db).filter((s) => s.task_id === taskId)
  for (const session of unfinishedSessions) {
    try {
      await ctx.registry.close(session.id)
    } catch {
      // session 可能已关闭，忽略
    }
    const updated = closeSession(db, session.id)
    if (updated) {
      broadcastSessionUpdated(toSessionRowOut(ctx.registry, updated))
    }
  }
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

/**
 * 收集第一条 Agent 评论前的所有用户评论，合并为 description。
 * 用于 close 重复任务时复制到新实例。
 */
function collectUserCommentsBeforeAgent(taskId: string): string | undefined {
  const events = listTaskEvents(taskId)
  const userComments: string[] = []
  for (const event of events) {
    if (event.type !== 'comment') continue
    if (event.author_type === 'agent') break
    if ('content' in event && event.content) {
      userComments.push(event.content)
    }
  }
  return userComments.length > 0 ? userComments.join('\n\n') : undefined
}

export const handleTaskReopen: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/reopen', TaskReopenParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  // 创建 task_reopened 事件
  const event: TaskEvent = {
    id: 0,
    task_id: params.id,
    type: 'task_reopened',
    author_id: params.author_id,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    created_at: Date.now(),
  }
  await handleTaskEvent(event)

  // 重新启动已分配的 Agent session
  await ensureAgentSessionsStarted(ctx.registry, db, params.id, task.agent_ids)

  const updatedTask = getTask(db, params.id)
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

  // 1. 发射 stage_changed 事件（auto_comment + mentioned_agent_ids 嵌入同一事件）
  const currentAgents = stageRow?.mentioned_agent_ids.length
    ? (getTask(db, params.id)?.agent_ids ?? [])
    : []
  const agentsToAdd = stageRow
    ? stageRow.mentioned_agent_ids
        .filter((agentId) => {
          const exists = getAgent(db, agentId) !== undefined
          if (!exists) {
            console.warn(`[task-lifecycle] 忽略不存在的 Agent: "${agentId}"`)
          }
          return exists
        })
        .filter((agentId) => !currentAgents.includes(agentId))
    : []

  // 确定 content：优先使用 params.comment，其次使用 stage 的 auto_comment
  const content = params.comment ?? stageRow?.auto_comment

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
    ...(agentsToAdd.length > 0 ? { add_agents: agentsToAdd } : {}),
  }
  await handleTaskEvent(event)

  // 2. 启动自动分配的 agent session
  if (agentsToAdd.length > 0) {
    await ensureAgentSessionsStarted(ctx.registry, db, params.id, agentsToAdd)
  }

  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}
