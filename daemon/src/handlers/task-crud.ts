/**
 * Task CRUD — list / get / getEvents / create / update
 */
import { parseInbound } from '../api-helpers'
import { getAgent } from '../db/agents'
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
import { isExternalAgent } from '../services/external-agent'
import { calculateNextRunAt } from '../services/recurring-rule'
import { extractMentionedCredentialIds, extractMentionedRepoIds } from '../utils/markdown-mentions'
import { broadcastTaskCreated, broadcastTaskEvent, broadcastTaskUpdated } from './broadcast'
import { handleTaskEventSync, listTaskEventsForWire } from './task-event'
import { computeInitialNextRunAt } from './task-recurring'

function assertRecurringAgentsAreExecutable(db: DrizzleDb, agentIds: string[]): void {
  for (const agentId of agentIds) {
    const agent = getAgent(db, agentId)
    if (isExternalAgent(agent)) {
      throw new RpcError('InvalidParams', `外部 Agent "${agentId}" 不能执行重复任务`)
    }
  }
}

export const handleTaskList: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/list', TaskListParamsSchema, rawParams)
  const db = getDatabase()
  return listTasks(db, {
    repoId: params.repo_id,
    status: params.status,
    isRecurring: params.is_recurring,
  })
    .filter((t) => {
      // 过滤自检任务：repo_type='test' 的任务不出现在列表中
      const repo = getRepo(db, t.repo_id)
      return repo?.repo_type !== 'test'
    })
    .map((t) => TaskRowSchema.parse(t))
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
  assertRecurringAgentsAreExecutable(db, params.recurring_agent_ids ?? [])

  const createdAt = Date.now()
  const eventsToBroadcast: TaskEvent[] = []

  // 事务内：原子化 createTask + 写入 task_created 事件
  // 广播在事务提交后统一做（与 handleTaskClose / handleTaskCopy 模式一致）
  const task = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb

    const row = createTask(txa, {
      repo_id: params.repo_id,
      title: params.title,
      description: params.description,
      is_recurring: params.is_recurring,
      recurrence_rule: params.recurrence_rule,
      dtstart: params.dtstart,
      recurring_agent_ids: params.recurring_agent_ids,
      next_run_at: computeInitialNextRunAt(params.recurrence_rule ?? null, params.dtstart),
      // 从 description 解析资源 mention 并直接投影到新任务字段
      credential_ids: params.description ? extractMentionedCredentialIds(params.description) : [],
      referenced_repo_ids: params.description ? extractMentionedRepoIds(params.description) : [],
    })

    // 创建 task_created 事件（description 不写入事件——描述是任务状态，从 TaskConfig 读）
    const event: TaskEvent = {
      id: 0, // handleTaskEventSync 会返回含自增 ID 的新事件对象
      task_id: row.id,
      type: 'task_created',
      author_id: params.author_id,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: createdAt,
      title: params.title,
      repo_id: params.repo_id,
    }

    eventsToBroadcast.push(handleTaskEventSync(event, txa))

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
  return listTaskEventsForWire(params.task_id, params.after_id)
}

export const handleTaskUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/update', TaskUpdateParamsSchema, rawParams)

  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }
  if (params.recurring_agent_ids !== undefined) {
    assertRecurringAgentsAreExecutable(db, params.recurring_agent_ids)
  } else if (params.is_recurring === true && !task.is_recurring) {
    assertRecurringAgentsAreExecutable(db, task.recurring_agent_ids)
  }

  // title 和 description：直接 DB 更新，不走事件溯源，不通知 Agent
  const directUpdates: Parameters<typeof updateTask>[2] = {}

  if (params.title !== undefined) directUpdates.title = params.title
  if (params.description !== undefined) {
    directUpdates.description = params.description
    // 增量合并：从新 description 中提取 mention 并与已有字段合并（去重）
    const newDsIds = extractMentionedCredentialIds(params.description)
    const newRepoIds = extractMentionedRepoIds(params.description)
    if (newDsIds.length > 0) {
      directUpdates.credentialIds = [...new Set([...task.credential_ids, ...newDsIds])]
    }
    if (newRepoIds.length > 0) {
      directUpdates.referencedRepoIds = [...new Set([...task.referenced_repo_ids, ...newRepoIds])]
    }
  }

  if (Object.keys(directUpdates).length > 0) {
    updateTask(db, params.id, directUpdates)
  }

  // recurring 字段处理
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

  // 返回更新后的 Task + 广播 task.updated
  const updatedTask = getTask(db, params.id)
  const parsed = TaskRowSchema.parse(updatedTask)
  broadcastTaskUpdated(parsed)
  return parsed
}
