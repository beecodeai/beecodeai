/**
 * Task Event Sourcing — 状态机实现
 *
 * 所有 Task 变更都建模为不可变事件。
 * 状态机从事件重建 Task 状态。
 */

import type {
  AgentsUpdatedEvent,
  LabelAddedEvent,
  LabelRemovedEvent,
  LabelsUpdatedEvent,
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
  label_added: handleLabelAdded,
  label_removed: handleLabelRemoved,
  labels_updated: handleLabelsUpdated,
  agents_updated: handleAgentsUpdated,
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
    labels: [],
    agentIds: [],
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

function handleLabelAdded(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as LabelAddedEvent
  const labels = [...task.labels]
  if (!labels.includes(e.label)) {
    labels.push(e.label)
  }
  return {
    ...task,
    labels,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleLabelRemoved(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as LabelRemovedEvent
  return {
    ...task,
    labels: task.labels.filter((l) => l !== e.label),
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleLabelsUpdated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as LabelsUpdatedEvent
  let labels = [...task.labels]
  const add = Array.isArray(e.add) ? e.add : []
  const remove = Array.isArray(e.remove) ? e.remove : []
  for (const label of add) {
    if (!labels.includes(label)) labels.push(label)
  }
  const removeSet = new Set(remove)
  labels = labels.filter((l) => !removeSet.has(l))
  return {
    ...task,
    labels,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleAgentsUpdated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as AgentsUpdatedEvent
  const agentIds = [...task.agentIds]
  const add = Array.isArray(e.add) ? e.add : []
  const remove = Array.isArray(e.remove) ? e.remove : []
  for (const id of add) {
    if (!agentIds.includes(id)) agentIds.push(id)
  }
  const removeSet = new Set(remove)
  return {
    ...task,
    agentIds: agentIds.filter((id) => !removeSet.has(id)),
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
}

function handleStageChanged(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as StageChangedEvent
  return {
    ...task,
    stage: e.new_stage,
    updatedAt: e.created_at,
    lastEventId: e.id,
  }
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
