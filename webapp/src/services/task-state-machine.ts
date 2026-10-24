/**
 * Task Event Sourcing — 状态机实现
 *
 * 所有 Task 变更都建模为不可变事件。
 * 状态机从事件重建 Task 状态。
 */

import type {
  AgentsUpdatedEvent,
  TaskConfig,
  TaskCreatedEvent,
  TaskEvent,
  TasksLinkedEvent,
  TaskTriggeredEvent,
  WorkflowActionEvent,
} from '../lib/schemas/task-events'

type EventHandler = (event: TaskEvent, task: TaskConfig) => TaskConfig

// 事件路由表
const eventHandlers: Record<string, EventHandler> = {
  task_created: handleTaskCreated,
  agents_updated: handleAgentsUpdated,
  workflow_action: handleWorkflowEvent,
  task_closed: handleTaskClosed,
  task_reopened: handleTaskReopened,
  // comment / reaction 也可带 newStage：accept 验收卡会推进阶段，reviewer reject 退回。
  comment: handleWorkflowEvent,
  reaction: handleWorkflowEvent,
  auto_follow_up: handleComment,
  pull_request_merged: handleComment,
  tasks_linked: handleTasksLinked,
  task_triggered: handleTaskTriggered,
  // child_event 只作父任务展示，不改父任务状态。
}

/**
 * 状态机入口：应用单个事件到 Task
 */
export function applyEvent(event: TaskEvent, task: TaskConfig): TaskConfig {
  if (event.id < 0) return task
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
    id: 0,
    repoId: null,
    teamId: 0,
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
    parentTaskId: null,
    parentTitle: null,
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

/** comment / reaction / workflow_action 共用：只有带 newStage 且与当前不同才推进阶段。 */
function handleWorkflowEvent(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as WorkflowActionEvent
  const withAgents = e.agentChanges
    ? applyAgentChanges({ ...e, changes: e.agentChanges }, task)
    : task
  const nextStage = e.newStage
  return {
    ...withAgents,
    ...(nextStage && nextStage !== withAgents.workflowStage ? { workflowStage: nextStage } : {}),
    autoFollowUpEnabled: nextStage === 'done' ? false : withAgents.autoFollowUpEnabled,
    privilegedMode:
      e.workflowAction === 'enter-privileged'
        ? true
        : e.workflowAction === 'exit-privileged' || nextStage === 'done'
          ? false
          : withAgents.privilegedMode,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}

function handleTaskCreated(event: TaskEvent, task: TaskConfig): TaskConfig {
  const e = event as TaskCreatedEvent
  return {
    ...task,
    id: e.taskId,
    status: 'open',
    createdAt: e.createdAt,
    updatedAt: e.createdAt,
    lastEventId: e.id,
  }
}

function handleAgentsUpdated(event: TaskEvent, task: TaskConfig): TaskConfig {
  return applyAgentChanges(event as AgentsUpdatedEvent, task)
}

function handleTaskClosed(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    status: 'closed',
    // 任务关闭即取消本用户置顶；服务端已清理，这里保证事件驱动的本地状态一致。
    pinnedAt: null,
    privilegedMode: false,
    autoFollowUpEnabled: false,
    closedAt: event.createdAt,
    updatedAt: event.createdAt,
    lastEventId: event.id,
  }
}

function handleTaskReopened(event: TaskEvent, task: TaskConfig): TaskConfig {
  return {
    ...task,
    status: 'open',
    // done 是终态；关闭后重开回到讨论，与服务端一致。
    ...(task.workflowStage === 'done' ? { workflowStage: 'discussing' as const } : {}),
    privilegedMode: false,
    closedAt: null,
    updatedAt: event.createdAt,
    lastEventId: event.id,
  }
}

function applyAgentChanges(
  event: Pick<AgentsUpdatedEvent, 'id' | 'createdAt' | 'changes'>,
  task: TaskConfig,
): TaskConfig {
  const agentIds = [...task.agentIds]
  const pausedAgentIds = [...task.pausedAgentIds]
  let { executorAgentId, reviewerAgentId } = task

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
      if (change.fromStatus !== 'active' || change.toStatus !== 'paused' || activeIndex === -1) {
        throw new Error(`pause_agent target is not active: ${change.agentId}`)
      }
      agentIds.splice(activeIndex, 1)
      pausedAgentIds.push(change.agentId)
    }
    if (change.action === 'resume_agent') {
      if (change.fromStatus !== 'paused' || change.toStatus !== 'active' || pausedIndex === -1) {
        throw new Error(`resume_agent target is not paused: ${change.agentId}`)
      }
      pausedAgentIds.splice(pausedIndex, 1)
      agentIds.push(change.agentId)
    }
    if (change.action === 'remove_agent') {
      if (
        (change.fromStatus === 'active' && activeIndex === -1) ||
        (change.fromStatus === 'paused' && pausedIndex === -1)
      ) {
        throw new Error(`remove_agent target status mismatch: ${change.agentId}`)
      }
      if (activeIndex !== -1) agentIds.splice(activeIndex, 1)
      if (pausedIndex !== -1) pausedAgentIds.splice(pausedIndex, 1)
    }
    if (change.action === 'assign_role') {
      const currentRoleAgentId = change.role === 'executor' ? executorAgentId : reviewerAgentId
      if (currentRoleAgentId !== change.fromAgentId) {
        throw new Error(`assign_role fromAgentId mismatch: ${change.role}`)
      }
      if (
        change.toAgentId !== null &&
        ![...agentIds, ...pausedAgentIds].includes(change.toAgentId)
      ) {
        throw new Error(`assign_role target is not a member: ${change.role}`)
      }
      if (change.role === 'executor') executorAgentId = change.toAgentId
      else reviewerAgentId = change.toAgentId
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
  if (!relatedIds.includes(e.relatedTaskId)) {
    relatedIds.push(e.relatedTaskId)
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
