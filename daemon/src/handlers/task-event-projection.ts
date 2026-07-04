/**
 * Task Event Projection — 根据事件类型计算 tasks 表更新字段
 *
 * 纯函数，不依赖数据库或外部模块，仅依赖 TaskEvent 类型。
 */
import type { TaskEvent } from '../schemas/task-events'

/**
 * 应用事件到 Task（投影逻辑）
 */
export function applyEventToTask(
  event: TaskEvent,
  task: {
    id: string
    agentIds: string
    pausedAgentIds?: string | null
    relatedIds?: string | null
  },
): Record<string, unknown> {
  const base = {
    updatedAt: event.created_at,
    lastEventId: event.id,
  }

  switch (event.type) {
    case 'task_created':
      return {
        ...base,
        title: event.new_title,
        repoId: event.repo_id,
        status: 'open',
      }

    case 'title_changed':
      return {
        ...base,
        title: event.new_title,
      }

    case 'agents_updated': {
      const agentIds = JSON.parse(task.agentIds) as string[]
      const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
      const addedSet = new Set(event.added)
      const pausedSet = new Set(event.paused)
      const removedSet = new Set(event.removed)
      // added: 入 active，从 paused 清（互斥）
      for (const id of event.added) {
        if (!agentIds.includes(id)) agentIds.push(id)
      }
      // paused: 入 paused，从 active 清
      for (const id of event.paused) {
        if (!pausedIds.includes(id)) pausedIds.push(id)
      }
      return {
        ...base,
        agentIds: JSON.stringify(
          agentIds.filter((id) => !pausedSet.has(id) && !removedSet.has(id)),
        ),
        pausedAgentIds: JSON.stringify(
          pausedIds.filter((id) => !addedSet.has(id) && !removedSet.has(id)),
        ),
      }
    }

    case 'task_closed':
      return {
        ...base,
        status: 'closed',
        closedAt: event.created_at,
      }

    case 'task_reopened':
      return {
        ...base,
        status: 'open',
        closedAt: null,
      }

    case 'comment':
      // Comment 不修改 Task 状态，只更新 lastEventId
      return base

    case 'tasks_linked': {
      const relatedIds = JSON.parse(task.relatedIds ?? '[]') as string[]
      if (!relatedIds.includes(event.related_task_id)) {
        relatedIds.push(event.related_task_id)
      }
      return {
        ...base,
        relatedIds: JSON.stringify(relatedIds),
      }
    }

    case 'stage_changed': {
      const result: Record<string, unknown> = { ...base, stage: event.new_stage }
      // add_agents: 自动分配 mentioned agents（与 agents_updated 投影逻辑一致）
      if (event.add_agents && event.add_agents.length > 0) {
        const agentIds = JSON.parse(task.agentIds) as string[]
        const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
        const addSet = new Set(event.add_agents)
        for (const id of event.add_agents) {
          if (!agentIds.includes(id)) agentIds.push(id)
        }
        result.agentIds = JSON.stringify(agentIds)
        // add 时同步从 paused 清理，保证互斥
        result.pausedAgentIds = JSON.stringify(pausedIds.filter((id) => !addSet.has(id)))
      }
      return result
    }

    case 'task_triggered':
      // task_triggered 不修改 Task 字段（last_triggered_at 由 triggerRecurringTask 直接更新）
      return base

    default:
      return base
  }
}
