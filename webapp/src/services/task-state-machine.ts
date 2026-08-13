/**
 * Task Event Sourcing — 状态机实现
 *
 * 所有 Task 变更都建模为不可变事件。
 * 状态机从事件重建 Task 状态。
 */

import type {
  AgentsUpdatedEvent,
  StageChangedEvent,
  TaskConfig,
  TaskCreatedEvent,
  TaskEvent,
  TasksLinkedEvent,
  TaskTriggeredEvent,
  WorkflowActionEvent,
} from '../lib/schemas/task-events'
import { resolveTaskAgentRoles } from './task-agent-roles.js'

type EventHandler = (event: TaskEvent, task: TaskConfig) => TaskConfig

// 事件路由表
const eventHandlers: Record<string, EventHandler> = {
  task_created: handleTaskCreated,
  agents_updated: handleAgentsUpdated,
  stage_changed: handleStageChanged,
  workflow_action: handleWorkflowAction,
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
  if (task.lastEventId !== null && event.id <= task.lastEventId) return task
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
    description: '',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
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
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
  }
}

function handleWorkflowAction(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as WorkflowActionEvent
  return {
    ...task,
    workflowStage: e.new_stage,
    privilegedMode:
      e.workflow_action === 'enter-privileged'
        ? true
        : e.workflow_action === 'exit-privileged' || e.new_stage === 'done'
          ? false
          : task.privilegedMode,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}

function handleTaskCreated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TaskCreatedEvent
  return {
    ...task,
    id: e.taskId,
    repoId: e.repoId,
    title: e.title,
    status: 'open',
    createdAt: e.createdAt,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}

function handleAgentsUpdated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as AgentsUpdatedEvent
  if ('changes' in e) return applyAgentChanges(e, task)
  const agentIds = [...task.agentIds]
  const pausedIds = [...(task.pausedAgentIds ?? [])]
  const added = Array.isArray(e.added) ? e.added : []
  const paused = Array.isArray(e.paused) ? e.paused : []
  const removed = Array.isArray(e.removed) ? e.removed : []
  const addedSet = new Set(added)
  const pausedSet = new Set(paused)

  // ─── 优先级：added > paused > removed ───
  // added: 入 active，从 paused 清
  for (const id of added) {
    if (!agentIds.includes(id)) agentIds.push(id)
    const idx = pausedIds.indexOf(id)
    if (idx !== -1) pausedIds.splice(idx, 1)
  }
  // paused: 入 paused，从 active 清（不影响 added）
  for (const id of paused) {
    if (!addedSet.has(id)) {
      if (!pausedIds.includes(id)) pausedIds.push(id)
      const idx = agentIds.indexOf(id)
      if (idx !== -1) agentIds.splice(idx, 1)
    }
  }
  // removed: 从 active 和 paused 清（不影响 added 和 paused）
  for (const id of removed) {
    if (!addedSet.has(id) && !pausedSet.has(id)) {
      const idxA = agentIds.indexOf(id)
      if (idxA !== -1) agentIds.splice(idxA, 1)
      const idxP = pausedIds.indexOf(id)
      if (idxP !== -1) pausedIds.splice(idxP, 1)
    }
  }

  return {
    ...task,
    agentIds,
    pausedAgentIds: pausedIds,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}

function handleStageChanged(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as StageChangedEvent
  const result: TaskConfig = {
    ...task,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
  // 处理 addAgents（与 handleAgentsUpdated 逻辑一致）
  if (e.addAgents && e.addAgents.length > 0) {
    const agentIds = [...task.agentIds]
    const pausedIds = [...(task.pausedAgentIds ?? [])]
    const addSet = new Set(e.addAgents)
    for (const id of e.addAgents) {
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
    privilegedMode: false,
    closedAt: event.createdAt,
    updatedAt: event.createdAt,
    lastEventId: event.id,
  }
}

function handleTaskReopened(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    status: 'open',
    privilegedMode: false,
    closedAt: null,
    updatedAt: event.createdAt,
    lastEventId: event.id,
  }
}

function applyAgentChanges(
  event: Extract<AgentsUpdatedEvent, { changes: unknown }>,
  task: TaskConfig,
): TaskConfig {
  const agentIds = [...task.agentIds]
  const pausedAgentIds = [...task.pausedAgentIds]
  let { executorAgentId, reviewerAgentId } = resolveTaskAgentRoles(
    agentIds,
    pausedAgentIds,
    task.executorAgentId,
    task.reviewerAgentId,
  )

  for (const change of event.changes) {
    const activeIndex = 'agentId' in change ? agentIds.indexOf(change.agentId) : -1
    const pausedIndex = 'agentId' in change ? pausedAgentIds.indexOf(change.agentId) : -1
    if (change.action === 'assign_agent') {
      if (activeIndex !== -1 || pausedIndex !== -1) {
        throw new Error(`assign_agent target is already a member: ${change.agentId}`)
      }
      agentIds.push(change.agentId)
    }
    if (change.action === 'pause_agent') {
      if (change.from_status !== 'active' || change.to_status !== 'paused' || activeIndex === -1) {
        throw new Error(`pause_agent target is not active: ${change.agentId}`)
      }
      agentIds.splice(activeIndex, 1)
      pausedAgentIds.push(change.agentId)
    }
    if (change.action === 'resume_agent') {
      if (change.from_status !== 'paused' || change.to_status !== 'active' || pausedIndex === -1) {
        throw new Error(`resume_agent target is not paused: ${change.agentId}`)
      }
      pausedAgentIds.splice(pausedIndex, 1)
      agentIds.push(change.agentId)
    }
    if (change.action === 'remove_agent') {
      if (
        (change.from_status === 'active' && activeIndex === -1) ||
        (change.from_status === 'paused' && pausedIndex === -1)
      ) {
        throw new Error(`remove_agent target status mismatch: ${change.agentId}`)
      }
      if (activeIndex !== -1) agentIds.splice(activeIndex, 1)
      if (pausedIndex !== -1) pausedAgentIds.splice(pausedIndex, 1)
    }
    if (change.action === 'assign_role') {
      const currentRoleAgentId = change.role === 'executor' ? executorAgentId : reviewerAgentId
      if (currentRoleAgentId !== change.from_agentId) {
        throw new Error(`assign_role from_agentId mismatch: ${change.role}`)
      }
      if (
        change.to_agentId !== null &&
        ![...agentIds, ...pausedAgentIds].includes(change.to_agentId)
      ) {
        throw new Error(`assign_role target is not a member: ${change.role}`)
      }
      if (change.role === 'executor') executorAgentId = change.to_agentId
      else reviewerAgentId = change.to_agentId
    }
  }

  const members = new Set([...agentIds, ...pausedAgentIds])
  if (
    (members.size === 0 && (executorAgentId !== null || reviewerAgentId !== null)) ||
    (members.size > 0 &&
      (!executorAgentId ||
        !reviewerAgentId ||
        !members.has(executorAgentId) ||
        !members.has(reviewerAgentId)))
  ) {
    throw new Error('agents_updated violates role membership invariants')
  }

  return {
    ...task,
    agentIds,
    pausedAgentIds,
    executorAgentId,
    reviewerAgentId,
    updatedAt: event.createdAt,
    lastEventId: event.id,
  }
}

function handleComment(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    lastEventId: event.id,
    updatedAt: event.createdAt,
  }
}

function handleTasksLinked(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TasksLinkedEvent
  const relatedIds = [...task.relatedIds]
  if (!relatedIds.includes(e.related_taskId)) {
    relatedIds.push(e.related_taskId)
  }
  return {
    ...task,
    relatedIds,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}

function handleTaskTriggered(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TaskTriggeredEvent
  return {
    ...task,
    lastTriggeredAt: e.createdAt,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}
