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
      const addSet = new Set(event.add)
      const removeSet = new Set(event.remove)
      for (const id of event.add) {
        if (!agentIds.includes(id)) agentIds.push(id)
      }
      return {
        ...base,
        agentIds: JSON.stringify(agentIds.filter((id) => !removeSet.has(id))),
        // add 时同步从 paused 清理，保证互斥（防御 stage/recurring 等入口误用）
        pausedAgentIds: JSON.stringify(pausedIds.filter((id) => !addSet.has(id))),
      }
    }

    case 'agents_paused': {
      // 互斥双写：agent_ids（active）与 paused_agent_ids（paused）始终互斥
      const agentIds = JSON.parse(task.agentIds) as string[]
      const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
      const addSet = new Set(event.add) // 暂停：移出 active，入 paused
      const removeSet = new Set(event.remove) // 恢复：移出 paused，回 active
      for (const id of event.add) {
        if (!pausedIds.includes(id)) pausedIds.push(id)
      }
      for (const id of event.remove) {
        if (!agentIds.includes(id)) agentIds.push(id)
      }
      return {
        ...base,
        agentIds: JSON.stringify(agentIds.filter((id) => !addSet.has(id))),
        pausedAgentIds: JSON.stringify(pausedIds.filter((id) => !removeSet.has(id))),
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
