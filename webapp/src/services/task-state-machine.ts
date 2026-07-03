/**
 * Task Event Sourcing — 状态机实现
 *
 * 所有 Task 变更都建模为不可变事件。
 * 状态机从事件重建 Task 状态。
 */

import type {
  AgentsPausedEvent,
  AgentsUpdatedEvent,
  StageChangedEvent,
  TaskConfig,
  TaskCreatedEvent,
  TaskEvent,
  TasksLinkedEvent,
  TaskTriggeredEvent,
  TitleChangedEvent,
} from '../lib/schemas/task-events'

type EventHandler = (event: TaskEvent, task: TaskConfig) => TaskConfig

// 事件路由表
const eventHandlers: Record<string, EventHandler> = {
  task_created: handleTaskCreated,
  title_changed: handleTitleChanged,
  agents_updated: handleAgentsUpdated,
  agents_paused: handleAgentsPaused,
  stage_changed: handleStageChanged,
  task_closed: handleTaskClosed,
  task_reopened: handleTaskReopened,
  comment: handleComment,
  tasks_linked: handleTasksLinked,
  task_triggered: handleTaskTriggered,
}

/**
 * 状态机入口：应用单个事件到 Task
 */
export function applyEvent(event: TaskEvent, task: TaskConfig): TaskConfig {
  const handler = eventHandlers[event.type]
  if (!handler) return task
  return handler(event, task)
}

/**
 * 从事件重建状态
 */
export function buildTaskFromEvents(events: TaskEvent[]): TaskConfig {
  let task = createInitialTaskConfig()
  for (const event of events) {
    task = applyEvent(event, task)
  }
  return task
}

/**
 * 创建初始 Task 配置
 */
export function createInitialTaskConfig(): TaskConfig {
  return {
    id: '',
    num: 0,
    repoId: '',
    title: '',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    stage: null,
    lastEventId: null,
    parentId: null,
    relatedIds: [],
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
    isRecurring: false,
    recurrenceRule: null,
    dtstart: null,
    nextRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
  }
}

function handleTaskCreated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TaskCreatedEvent
  return {
    ...task,
    id: e.task_id,
    repoId: e.repo_id,
    title: e.title,
    status: 'open',
    createdAt: e.created_at,
    updatedAt: e.created_at,
    lastEventId: e.id,
    isRecurring: e.is_recurring ?? task.isRecurring,
    recurrenceRule: e.recurrence_rule ?? task.recurrenceRule,
    dtstart: e.dtstart ?? task.dtstart,
    nextRunAt: e.next_run_at ?? task.nextRunAt,
    lastTriggeredAt: e.last_triggered_at ?? task.lastTriggeredAt,
    recurringAgentIds: e.recurring_agent_ids ?? task.recurringAgentIds,
  }
}

function handleTitleChanged(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TitleChangedEvent
  return {
    ...task,
    title: e.new_title,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}
function handleAgentsUpdated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as AgentsUpdatedEvent
  const agentIds = [...task.agentIds]
  const pausedIds = [...(task.pausedAgentIds ?? [])]
  const add = Array.isArray(e.add) ? e.add : []
  const remove = Array.isArray(e.remove) ? e.remove : []
  const addSet = new Set(add)
  for (const id of add) {
    if (!agentIds.includes(id)) agentIds.push(id)
  }
  const removeSet = new Set(remove)
  return {
    ...task,
    agentIds: agentIds.filter((id) => !removeSet.has(id)),
    // add 时同步从 paused 清理，保证互斥（与 daemon 投影对齐）
    pausedAgentIds: pausedIds.filter((id) => !addSet.has(id)),
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleAgentsPaused(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as AgentsPausedEvent
  const agentIds = [...task.agentIds]
  const pausedIds = [...(task.pausedAgentIds ?? [])]
  const add = Array.isArray(e.add) ? e.add : []
  const remove = Array.isArray(e.remove) ? e.remove : []
  const addSet = new Set(add)
  const removeSet = new Set(remove)
  // 暂停：add 从 active 移到 paused（互斥）
  for (const id of add) {
    if (!pausedIds.includes(id)) pausedIds.push(id)
  }
  // 恢复：remove 从 paused 移回 active（互斥）
  for (const id of remove) {
    if (!agentIds.includes(id)) agentIds.push(id)
  }
  return {
    ...task,
    agentIds: agentIds.filter((id) => !addSet.has(id)),
    pausedAgentIds: pausedIds.filter((id) => !removeSet.has(id)),
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleStageChanged(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as StageChangedEvent
  const result: TaskConfig = {
    ...task,
    stage: e.new_stage,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
  // 处理 add_agents（与 handleAgentsUpdated 逻辑一致）
  if (e.add_agents && e.add_agents.length > 0) {
    const agentIds = [...task.agentIds]
    const pausedIds = [...(task.pausedAgentIds ?? [])]
    const addSet = new Set(e.add_agents)
    for (const id of e.add_agents) {
      if (!agentIds.includes(id)) agentIds.push(id)
    }
    result.agentIds = agentIds
    // add 时同步从 paused 清理，保证互斥
    result.pausedAgentIds = pausedIds.filter((id) => !addSet.has(id))
  }
  return result
}

function handleTaskClosed(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    status: 'closed',
    closedAt: event.created_at,
    updatedAt: event.created_at,
    lastEventId: event.id,
  }
}

function handleTaskReopened(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    status: 'open',
    closedAt: null,
    updatedAt: event.created_at,
    lastEventId: event.id,
  }
}

function handleComment(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    lastEventId: event.id,
    updatedAt: event.created_at,
  }
}

function handleTasksLinked(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TasksLinkedEvent
  const relatedIds = [...task.relatedIds]
  if (!relatedIds.includes(e.related_task_id)) {
    relatedIds.push(e.related_task_id)
  }
  return {
    ...task,
    relatedIds,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleTaskTriggered(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TaskTriggeredEvent
  return {
    ...task,
    lastTriggeredAt: e.created_at,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}
