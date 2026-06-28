/**
 * RPC Handlers — Task CRUD + 状态管理 + agentIds 操作 + Session 集成
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 *
 * Session 集成：
 * - updateAgents → 为 add 中的 agent 创建 Session + 启动，关闭 remove 中的 Session
 * - close → 关闭所有 active Session + 广播 task.closed
 *
 * Event Sourcing：
 * - 所有 Task 变更都建模为不可变事件
 * - 事件存储在 task_events 表，实时投影到 tasks 表
 */
import { parseInbound } from '../api-helpers'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { getRepo } from '../db/repos'
import { closeSession, listSessions, listUnfinishedSessions } from '../db/sessions'
import { getStage } from '../db/stages'
import { createTask, getTask, listTasks, updateTask } from '../db/tasks'
import type { HandlerCtx, RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import {
  TaskCloseParamsSchema,
  TaskCopyParamsSchema,
  TaskCreateParamsSchema,
  TaskGetEventsParamsSchema,
  TaskGetParamsSchema,
  TaskLinkParamsSchema,
  TaskListParamsSchema,
  TaskReopenParamsSchema,
  TaskTriggerParamsSchema,
  TaskUpdateAgentsParamsSchema,
  TaskUpdateParamsSchema,
  TaskUpdateStageParamsSchema,
} from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { calculateNextRunAt } from '../services/recurring-rule'
import { triggerRecurringTask } from '../services/recurring-task'
import { ensureSessionOpen } from '../services/session-lifecycle'
import { ensureAgentSessionsStarted } from '../services/session-service'
import { toSessionRowOut } from '../services/session-status'
import { broadcastSessionUpdated, broadcastTaskCreated, broadcastTaskEvent } from './broadcast'
import { handleTaskEvent, handleTaskEventSync, listTaskEvents } from './task-event'

/**
 * 计算重复任务的初始 next_run_at。
 *
 * - recurrence_rule + dtstart 都存在：返回下次 occurrence
 * - 否则（手动触发模式 / 非重复任务）：返回 null
 */
function computeInitialNextRunAt(
  recurrenceRule: string | null,
  dtstart: number | null | undefined,
): number | null {
  if (!recurrenceRule || dtstart == null) return null
  return calculateNextRunAt(recurrenceRule, dtstart, Date.now())
}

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

  // 先创建 Task 记录
  const task = createTask(db, {
    repo_id: params.repo_id,
    title: params.title,
    is_recurring: params.is_recurring,
    recurrence_rule: params.recurrence_rule,
    dtstart: params.dtstart,
    recurring_agent_ids: params.recurring_agent_ids,
    next_run_at: computeInitialNextRunAt(params.recurrence_rule ?? null, params.dtstart),
  })

  // 创建 task_created 事件
  const createdAt = Date.now()
  const event: TaskEvent = {
    id: 0, // 会在 handleTaskEvent 中更新
    task_id: task.id,
    type: 'task_created',
    author_id: params.author_id,
    author_type: params.author_type,
    created_at: createdAt,
    new_title: params.title,
    repo_id: params.repo_id,
  }

  await handleTaskEvent(event)

  // 如果有描述，自动创建 comment 事件作为第一条评论
  if (params.description) {
    const commentEvent: TaskEvent = {
      id: 0,
      task_id: task.id,
      type: 'comment',
      author_id: params.author_id,
      author_type: params.author_type,
      created_at: createdAt + 1,
      content: params.description,
    }
    await handleTaskEvent(commentEvent)
  }

  // DB 提交后广播全局通知（task.created）
  const parsedTask = TaskRowSchema.parse(task)
  broadcastTaskCreated(parsedTask)
  return parsedTask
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
  params: { id: string; author_id: string | null; author_type: 'human' | 'agent' | 'system' },
  createdAt: number,
): TaskEvent {
  return {
    id: 0,
    task_id: params.id,
    type: 'task_closed',
    author_id: params.author_id,
    author_type: params.author_type,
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

/**
 * close 重复任务时，在事务中创建下一个实例并建立双向关联。
 *
 * 在调用方的事务内执行：创建新任务 + 写入事件。
 * 广播由调用方在事务提交后统一做。
 *
 * @param description 预收集的用户评论（调用方在事务外收集，避免跨连接读问题）
 */
function createNextRecurringInstance(
  tx: DrizzleDb,
  task: ReturnType<typeof getTask> & {},
  closeEvent: TaskEvent,
  description: string | undefined,
  eventsToBroadcast: TaskEvent[],
): ReturnType<typeof getTask> & {} {
  const createdAt = closeEvent.created_at

  // 1. 创建新任务（继承模板配置，agent_ids 默认为空等待触发）
  const newTask = createTask(tx, {
    repo_id: task.repo_id,
    title: task.title,
    is_recurring: task.is_recurring,
    recurrence_rule: task.recurrence_rule,
    dtstart: task.dtstart,
    recurring_agent_ids: task.recurring_agent_ids,
    next_run_at: task.next_run_at,
  })

  // 2. task_created 事件（系统自动创建，author 为 system）
  const createdEvent: TaskEvent = {
    id: 0,
    task_id: newTask.id,
    type: 'task_created',
    author_id: null,
    author_type: 'system',
    created_at: createdAt + 1,
    new_title: newTask.title,
    repo_id: newTask.repo_id,
  }
  handleTaskEventSync(createdEvent, tx)
  eventsToBroadcast.push(createdEvent)

  // 3. 如果有 description，发 comment 事件（系统自动迁移）
  if (description) {
    const commentEvent: TaskEvent = {
      id: 0,
      task_id: newTask.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      created_at: createdAt + 2,
      content: description,
    }
    handleTaskEventSync(commentEvent, tx)
    eventsToBroadcast.push(commentEvent)
  }

  // 4. 双向 tasks_linked 事件
  const linkEvent1: TaskEvent = {
    id: 0,
    task_id: task.id,
    type: 'tasks_linked',
    author_id: null,
    author_type: 'system',
    created_at: createdAt + 3,
    related_task_id: newTask.id,
  }
  handleTaskEventSync(linkEvent1, tx)
  eventsToBroadcast.push(linkEvent1)

  const linkEvent2: TaskEvent = {
    id: 0,
    task_id: newTask.id,
    type: 'tasks_linked',
    author_id: null,
    author_type: 'system',
    created_at: createdAt + 4,
    related_task_id: task.id,
  }
  handleTaskEventSync(linkEvent2, tx)
  eventsToBroadcast.push(linkEvent2)

  return newTask
}

/**
 * 供调度器调用的内部函数：关闭当前重复任务并链式创建下一个实例。
 *
 * 与 handleTaskClose 的区别：
 * - 不走 RPC 层（无 parseInbound / Zod 校验）
 * - author 固定为 system（系统自动触发）
 * - 仅处理重复任务（非重复任务应由用户手动 close）
 *
 * @param ctx Handler 上下文（需要 registry 关闭 session）
 * @param taskId 要关闭的任务 ID
 */
export async function closeAndChainRecurringTask(ctx: HandlerCtx, taskId: string): Promise<void> {
  const db = getDatabase()
  const task = getTask(db, taskId)
  if (!task || !task.is_recurring || task.status !== 'open') return

  // 1. 关闭所有关联的未结束 session
  await closeTaskSessions(ctx, db, taskId)

  // 2. 事务前收集用户评论（避免跨连接读问题，与 handleTaskClose 一致）
  const description = collectUserCommentsBeforeAgent(taskId)

  // 3. 事件写入（task_closed + 链式创建）
  const createdAt = Date.now()
  const closeEvent: TaskEvent = {
    id: 0,
    task_id: taskId,
    type: 'task_closed',
    author_id: null,
    author_type: 'system',
    created_at: createdAt,
  }
  const eventsToBroadcast: TaskEvent[] = [closeEvent]

  const newTask = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    handleTaskEventSync(closeEvent, txa)
    return createNextRecurringInstance(txa, task, closeEvent, description, eventsToBroadcast)
  })

  // 3. 事务提交后统一广播
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  if (newTask) {
    broadcastTaskCreated(TaskRowSchema.parse(newTask))
  }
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
    created_at: Date.now(),
  }
  await handleTaskEvent(event)

  // 重新启动已分配的 Agent session
  await ensureAgentSessionsStarted(ctx.registry, db, params.id, task.agent_ids)

  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}

export const handleTaskUpdateAgents: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/updateAgents', TaskUpdateAgentsParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  const createdAt = Date.now()
  const add = params.add ?? []
  const remove = params.remove ?? []
  if (add.length === 0 && remove.length === 0) {
    throw new RpcError('InvalidParams', 'add 和 remove 不能同时为空')
  }

  const currentAgents = task.agent_ids
  const pausedAgents = task.paused_agent_ids

  // ─── remove → 暂停（移入 paused_agent_ids + 关闭 session） ───
  if (remove.length > 0) {
    // 关闭 remove 中每个 agent 的活跃 session
    for (const agentId of remove) {
      const sessions = listSessions(db, { taskId: params.id, agentId })
      for (const session of sessions) {
        if (session.ended_at !== null) continue
        try {
          await ctx.registry.close(session.id)
        } catch {
          // 忽略
        }
        closeSession(db, session.id)
        // 暂停时不广播 session.updated（静默关闭）
      }
    }

    // 发射 agents_paused 事件（暂停语义）
    const pausedEvent: TaskEvent = {
      id: 0,
      task_id: params.id,
      type: 'agents_paused',
      author_id: params.author_id,
      author_type: params.author_type,
      created_at: createdAt,
      add: remove,
      remove: [],
    }
    await handleTaskEvent(pausedEvent)
  }

  // ─── add → 区分"恢复暂停"和"真正新增" ───
  if (add.length > 0) {
    const pausedSet = new Set(pausedAgents)
    const toResume = add.filter((id) => pausedSet.has(id))
    const trulyNew = add.filter((id) => !currentAgents.includes(id) && !pausedSet.has(id))

    // 恢复已暂停的 agent
    if (toResume.length > 0) {
      const resumeEvent: TaskEvent = {
        id: 0,
        task_id: params.id,
        type: 'agents_paused',
        author_id: params.author_id,
        author_type: params.author_type,
        created_at: createdAt,
        add: [],
        remove: toResume,
      }
      await handleTaskEvent(resumeEvent)

      // reopen 最近已关闭的 session（保留上下文）
      for (const agentId of toResume) {
        const closedSessions = listSessions(db, { taskId: params.id, agentId }).filter(
          (s) => s.ended_at !== null,
        )
        const latest = closedSessions[0] // listSessions 按 createdAt DESC 排序
        if (latest) {
          try {
            await ensureSessionOpen(ctx.registry, latest.id)
          } catch (e) {
            console.error(`[task] Failed to reopen session ${latest.id} for agent ${agentId}:`, e)
          }
        }
      }
    }

    // 真正新的 agent
    if (trulyNew.length > 0) {
      const addEvent: TaskEvent = {
        id: 0,
        task_id: params.id,
        type: 'agents_updated',
        author_id: params.author_id,
        author_type: params.author_type,
        created_at: createdAt,
        add: trulyNew,
        remove: [],
      }
      await handleTaskEvent(addEvent)
      await ensureAgentSessionsStarted(ctx.registry, db, params.id, trulyNew)
    }
  }

  // 返回更新后的 Task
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
 * 2. 发射 stage_changed 事件
 * 3. 如果目标 stage 有 auto_comment，自动创建 comment 事件（system 类型）
 * 4. 如果目标 stage 有 mentioned_agent_ids，自动分配未分配的 agent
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
  }

  const createdAt = Date.now()

  // 1. 发射 stage_changed 事件
  const event: TaskEvent = {
    id: 0,
    task_id: params.id,
    type: 'stage_changed',
    author_id: params.author_id,
    author_type: params.author_type,
    created_at: createdAt,
    old_stage: task.stage,
    new_stage: params.stage,
  }
  await handleTaskEvent(event)

  // 2. 自动化触发
  if (stageRow) {
    // 2a. 自动评论
    if (stageRow.auto_comment) {
      const commentEvent: TaskEvent = {
        id: 0,
        task_id: params.id,
        type: 'comment',
        author_id: null,
        author_type: 'system',
        created_at: createdAt,
        content: stageRow.auto_comment,
      }
      await handleTaskEvent(commentEvent)
    }

    // 2b. 自动分配 mentioned agents
    if (stageRow.mentioned_agent_ids.length > 0) {
      const currentAgents = getTask(db, params.id)?.agent_ids ?? []
      const agentsToAdd = stageRow.mentioned_agent_ids.filter(
        (agentId) => !currentAgents.includes(agentId),
      )
      if (agentsToAdd.length > 0) {
        const agentsEvent: TaskEvent = {
          id: 0,
          task_id: params.id,
          type: 'agents_updated',
          author_id: null,
          author_type: 'system',
          created_at: createdAt,
          add: agentsToAdd,
          remove: [],
        }
        await handleTaskEvent(agentsEvent)
        await ensureAgentSessionsStarted(ctx.registry, db, params.id, agentsToAdd)
      }
    }
  }

  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}

/**
 * 获取 Task 的事件列表
 */
export const handleTaskGetEvents: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/getEvents', TaskGetEventsParamsSchema, rawParams)
  return listTaskEvents(params.task_id, params.after_id)
}

/**
 * 手动触发重复任务
 *
 * 调用 triggerRecurringTask 公共函数（与调度器共用）。
 * 行为：
 * - 空闲任务（agent_ids=[]）：启动 agent 执行
 * - 执行中任务（agent_ids 非空）：幂等返回当前状态
 *
 * 无论何种触发方式，都会推进 dtstart + 更新 next_run_at（避免调度器重复触发）。
 */
export const handleTaskTrigger: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/trigger', TaskTriggerParamsSchema, rawParams)
  const task = await triggerRecurringTask(ctx, params.id, params.author_id, params.author_type)
  return TaskRowSchema.parse(task)
}

/**
 * 复制任务到另一个代码库
 *
 * 语义：创建新任务（复制标题和评论），关闭旧任务，双向链接。
 * 旧任务 ID 保持不变，所有引用不失效。
 *
 * 限制：
 * - 有活跃 session 时禁止复制
 * - 重复任务禁止复制
 * - 源和目标 repo 不能相同
 */
export const handleTaskCopy: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('task/copy', TaskCopyParamsSchema, rawParams)
  const db = getDatabase()

  // === 前置校验 ===

  const sourceTask = getTask(db, params.id)
  if (!sourceTask) {
    throw new RpcError('TaskNotFound', '任务不存在')
  }

  const targetRepo = getRepo(db, params.target_repo_id)
  if (!targetRepo) {
    throw new RpcError('RepoNotFound', `项目 "${params.target_repo_id}" 不存在`)
  }

  if (sourceTask.repo_id === params.target_repo_id) {
    throw new RpcError('InvalidParams', '目标项目与当前项目相同')
  }

  // 活跃 session 检查
  const unfinishedSessions = listUnfinishedSessions(db).filter((s) => s.task_id === params.id)
  if (unfinishedSessions.length > 0) {
    throw new RpcError('TaskHasActiveSessions', '任务有活跃会话，请先关闭 Agent 后再复制')
  }

  // 重复任务检查
  if (sourceTask.is_recurring) {
    throw new RpcError('InvalidParams', '不能复制重复任务')
  }

  // === 读取源任务评论 ===
  const sourceEvents = listTaskEvents(params.id)
  const commentEvents = sourceEvents.filter(
    (e): e is TaskEvent & { type: 'comment'; content: string } =>
      e.type === 'comment' && 'content' in e,
  )

  const now = Date.now()
  const eventsToBroadcast: TaskEvent[] = []

  // === 事务写入 ===
  const newTask = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb

    // 1. 创建新任务（仅复制标题）
    const created = createTask(txa, {
      repo_id: params.target_repo_id,
      title: sourceTask.title,
    })

    // 2. task_created 事件
    const createdEvent: TaskEvent = {
      id: 0,
      task_id: created.id,
      type: 'task_created',
      author_id: params.author_id,
      author_type: params.author_type,
      created_at: now,
      new_title: sourceTask.title,
      repo_id: params.target_repo_id,
    }
    handleTaskEventSync(createdEvent, txa)
    eventsToBroadcast.push(createdEvent)

    // 3. 逐条复制评论（保留原作者，时间戳用 defensive clamp 避免超出现在）
    for (const ce of commentEvents) {
      const copyEvent: TaskEvent = {
        id: 0,
        task_id: created.id,
        type: 'comment',
        author_id: ce.author_id,
        author_type: ce.author_type,
        created_at: Math.min(ce.created_at, now - 1),
        content: ce.content,
      }
      handleTaskEventSync(copyEvent, txa)
      eventsToBroadcast.push(copyEvent)
    }

    // 4. 系统评论 → 新任务
    const newTaskComment: TaskEvent = {
      id: 0,
      task_id: created.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      created_at: now + 1,
      content: `此任务从 ${sourceTask.repo_id} 复制过来 → [#${sourceTask.id}](mention://task/${sourceTask.id})`,
    }
    handleTaskEventSync(newTaskComment, txa)
    eventsToBroadcast.push(newTaskComment)

    // 5. 系统评论 → 旧任务
    const oldTaskComment: TaskEvent = {
      id: 0,
      task_id: sourceTask.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      created_at: now + 2,
      content: `此任务已复制到 ${params.target_repo_id} → [#${created.id}](mention://task/${created.id})`,
    }
    handleTaskEventSync(oldTaskComment, txa)
    eventsToBroadcast.push(oldTaskComment)

    // 6-7. 双向 tasks_linked
    const link1: TaskEvent = {
      id: 0,
      task_id: sourceTask.id,
      type: 'tasks_linked',
      author_id: null,
      author_type: 'system',
      created_at: now + 3,
      related_task_id: created.id,
    }
    handleTaskEventSync(link1, txa)
    eventsToBroadcast.push(link1)

    const link2: TaskEvent = {
      id: 0,
      task_id: created.id,
      type: 'tasks_linked',
      author_id: null,
      author_type: 'system',
      created_at: now + 4,
      related_task_id: sourceTask.id,
    }
    handleTaskEventSync(link2, txa)
    eventsToBroadcast.push(link2)

    // 8. 关闭旧任务（如果还是 open 状态）
    if (sourceTask.status === 'open') {
      const closeEvent: TaskEvent = {
        id: 0,
        task_id: sourceTask.id,
        type: 'task_closed',
        author_id: params.author_id,
        author_type: params.author_type,
        created_at: now + 5,
      }
      handleTaskEventSync(closeEvent, txa)
      eventsToBroadcast.push(closeEvent)
    }

    return created
  })

  // === 事务提交后广播 ===
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  broadcastTaskCreated(TaskRowSchema.parse(newTask))

  return TaskRowSchema.parse(newTask)
}
