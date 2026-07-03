/**
 * Task CRUD — list / get / getEvents / create / update
 */
import { parseInbound } from '../api-helpers'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { getRepo } from '../db/repos'
import { createTask, getTask, listTasks, updateTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import {
  TaskCreateParamsSchema,
  TaskGetEventsParamsSchema,
  TaskGetParamsSchema,
  TaskListParamsSchema,
  TaskUpdateParamsSchema,
} from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { calculateNextRunAt } from '../services/recurring-rule'
import { broadcastTaskCreated, broadcastTaskEvent } from './broadcast'
import { handleTaskEvent, handleTaskEventSync, listTaskEvents } from './task-event'
import { computeInitialNextRunAt } from './task-recurring'

export const handleTaskList: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/list', TaskListParamsSchema, rawParams)
  return listTasks(getDatabase(), {
    repoId: params.repo_id,
    status: params.status,
    isRecurring: params.is_recurring,
    stage: params.stage,
  }).map((t) => TaskRowSchema.parse(t))
}

export const handleTaskGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/get', TaskGetParamsSchema, rawParams)
  const task = getTask(getDatabase(), params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }
  return TaskRowSchema.parse(task)
}

export const handleTaskCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/create', TaskCreateParamsSchema, rawParams)

  const db = getDatabase()
  const repo = getRepo(db, params.repo_id)
  if (!repo) {
    throw new RpcError('RepoNotFound', `Repo "${params.repo_id}" 不存在`)
  }

  const createdAt = Date.now()
  const eventsToBroadcast: TaskEvent[] = []

  // 事务内：原子化 createTask + 写入 task_created 事件
  // 广播在事务提交后统一做（与 handleTaskClose / handleTaskCopy 模式一致）
  const task = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb

    const row = createTask(txa, {
      repo_id: params.repo_id,
      title: params.title,
      is_recurring: params.is_recurring,
      recurrence_rule: params.recurrence_rule,
      dtstart: params.dtstart,
      recurring_agent_ids: params.recurring_agent_ids,
      next_run_at: computeInitialNextRunAt(params.recurrence_rule ?? null, params.dtstart),
    })

    // 创建 task_created 事件（description 嵌入 content 字段，避免拆分为两个事件）
    const event: TaskEvent = {
      id: 0, // 会在 handleTaskEventSync 中更新
      task_id: row.id,
      type: 'task_created',
      author_id: params.author_id,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: createdAt,
      new_title: params.title,
      repo_id: params.repo_id,
      ...(params.description ? { content: params.description } : {}),
      ...(params.is_recurring !== undefined ? { is_recurring: params.is_recurring } : {}),
      ...(params.recurrence_rule !== undefined ? { recurrence_rule: params.recurrence_rule } : {}),
      ...(params.dtstart !== undefined ? { dtstart: params.dtstart } : {}),
      ...(params.recurring_agent_ids !== undefined
        ? { recurring_agent_ids: params.recurring_agent_ids }
        : {}),
    }

    handleTaskEventSync(event, txa)
    eventsToBroadcast.push(event)

    return row
  })

  // 事务提交后广播（WebSocket push 不放事务内）
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  const parsedTask = TaskRowSchema.parse(task)
  broadcastTaskCreated(parsedTask)
  return parsedTask
}

/**
 * 获取 Task 的事件列表
 */
export const handleTaskGetEvents: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/getEvents', TaskGetEventsParamsSchema, rawParams)
  return listTaskEvents(params.task_id, params.after_id)
}

export const handleTaskUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/update', TaskUpdateParamsSchema, rawParams)

  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  // 创建 title_changed 事件
  if (params.title !== undefined) {
    const event: TaskEvent = {
      id: 0,
      task_id: params.id,
      type: 'title_changed',
      author_id: params.author_id,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: Date.now(),
      old_title: task.title,
      new_title: params.title,
    }
    await handleTaskEvent(event)
  }

  // recurring 字段处理（直接 DB 更新，不走事件溯源）
  if (params.is_recurring !== undefined && params.is_recurring !== task.is_recurring) {
    // is_recurring 状态变更
    if (params.is_recurring) {
      // 普通 → 重复：优先用传参，fallback 到保留的配置字段（支持永久关闭后复活）
      const rule = params.recurrence_rule ?? task.recurrence_rule ?? null
      const start = params.dtstart ?? task.dtstart ?? null
      const agentIds = params.recurring_agent_ids ?? task.recurring_agent_ids
      const nextRunAt = computeInitialNextRunAt(rule, start)
      updateTask(db, params.id, {
        isRecurring: true,
        recurrenceRule: rule,
        dtstart: start,
        recurringAgentIds: agentIds,
        nextRunAt,
      })
    } else {
      // 重复 → 普通：保留配置字段以便复用（与永久关闭行为一致）
      updateTask(db, params.id, {
        isRecurring: false,
        nextRunAt: null,
      })
    }
  } else if (params.is_recurring === true || task.is_recurring) {
    // 重复任务内部调整（recurrence_rule / dtstart / recurring_agent_ids 变更）
    const updates: Parameters<typeof updateTask>[2] = {}

    if (params.recurrence_rule !== undefined) updates.recurrenceRule = params.recurrence_rule
    if (params.dtstart !== undefined) updates.dtstart = params.dtstart
    if (params.recurring_agent_ids !== undefined)
      updates.recurringAgentIds = params.recurring_agent_ids

    // 如果 recurrence_rule 或 dtstart 变了，重算 next_run_at
    if (params.recurrence_rule !== undefined || params.dtstart !== undefined) {
      const rule =
        updates.recurrenceRule !== undefined ? updates.recurrenceRule : task.recurrence_rule
      const dtstart = updates.dtstart !== undefined ? updates.dtstart : task.dtstart
      updates.nextRunAt = rule && dtstart ? calculateNextRunAt(rule, dtstart, Date.now()) : null
    }

    if (Object.keys(updates).length > 0) {
      updateTask(db, params.id, updates)
    }
  }

  // 返回更新后的 Task
  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}
