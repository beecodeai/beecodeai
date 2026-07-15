/**
 * Task Event Projection — 根据事件类型计算 tasks 表更新字段
 *
 * 纯函数，不依赖数据库或外部模块，仅依赖 TaskEvent 类型。
 */
import type { TaskEvent } from '../schemas/task-events'
import { extractMentionedDataSourceIds, extractMentionedRepoIds } from '../utils/markdown-mentions'

/**
 * 从事件 content 中提取 data-source 和 repo mention，去重合并到现有投影字段。
 *
 * 所有携带评论正文的事件（comment / stage_changed）共用此逻辑，
 * 避免 comment create --stage ... 路径漏掉资源投影。
 */
function mergeResourceMentions(
  content: string | undefined,
  task: { dataSourceIds?: string | null; referencedRepoIds?: string | null },
): Record<string, unknown> {
  if (!content) return {}

  const currentDsIds = JSON.parse(task.dataSourceIds ?? '[]') as string[]
  const currentRepoIds = JSON.parse(task.referencedRepoIds ?? '[]') as string[]
  const newDsIds = extractMentionedDataSourceIds(content)
  const newRepoIds = extractMentionedRepoIds(content)

  const patch: Record<string, unknown> = {}
  if (newDsIds.length > 0) {
    patch.dataSourceIds = JSON.stringify([...new Set([...currentDsIds, ...newDsIds])])
  }
  if (newRepoIds.length > 0) {
    patch.referencedRepoIds = JSON.stringify([...new Set([...currentRepoIds, ...newRepoIds])])
  }
  return patch
}

/** 事件投影使用的 task 状态快照类型 */
export type TaskProjectionState = {
  id: string
  agentIds: string
  pausedAgentIds?: string | null
  relatedIds?: string | null
  dataSourceIds?: string | null
  referencedRepoIds?: string | null
}

/**
 * 应用事件到 Task（投影逻辑）
 */
export function applyEventToTask(
  event: TaskEvent,
  task: TaskProjectionState,
): Record<string, unknown> {
  const base = {
    updatedAt: event.created_at,
    lastEventId: event.id,
  }

  switch (event.type) {
    case 'task_created':
      return {
        ...base,
        title: event.title,
        repoId: event.repo_id,
        status: 'open',
      }

    case 'agents_updated': {
      const agentIds = JSON.parse(task.agentIds) as string[]
      const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
      const addedSet = new Set(event.added)
      const pausedSet = new Set(event.paused)
      const removedSet = new Set(event.removed)

      // ─── 防御：检测 added/paused/removed 集合重叠 ───
      for (const id of event.added) {
        if (pausedSet.has(id)) {
          console.warn(`[task-event-projection] agent "${id}" in both added and paused, added wins`)
        }
        if (removedSet.has(id)) {
          console.warn(
            `[task-event-projection] agent "${id}" in both added and removed, added wins`,
          )
        }
      }
      for (const id of event.paused) {
        if (removedSet.has(id)) {
          console.warn(
            `[task-event-projection] agent "${id}" in both paused and removed, paused wins`,
          )
        }
      }

      // ─── 优先级：added > paused > removed ───
      // added: 入 active，从 paused 清
      for (const id of event.added) {
        if (!agentIds.includes(id)) agentIds.push(id)
        const idx = pausedIds.indexOf(id)
        if (idx !== -1) pausedIds.splice(idx, 1)
      }
      // paused: 入 paused，从 active 清（不影响 added）
      for (const id of event.paused) {
        if (!addedSet.has(id)) {
          if (!pausedIds.includes(id)) pausedIds.push(id)
          const idx = agentIds.indexOf(id)
          if (idx !== -1) agentIds.splice(idx, 1)
        }
      }
      // removed: 从 active 和 paused 清（不影响 added 和 paused）
      for (const id of event.removed) {
        if (!addedSet.has(id) && !pausedSet.has(id)) {
          const idxA = agentIds.indexOf(id)
          if (idxA !== -1) agentIds.splice(idxA, 1)
          const idxP = pausedIds.indexOf(id)
          if (idxP !== -1) pausedIds.splice(idxP, 1)
        }
      }

      return {
        ...base,
        agentIds: JSON.stringify(agentIds),
        pausedAgentIds: JSON.stringify(pausedIds),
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
        agentIds: '[]',
        pausedAgentIds: '[]',
      }

    case 'comment': {
      // 从评论 content 中提取 data-source 和 repo mention，去重合并投影到 tasks 表
      return { ...base, ...mergeResourceMentions((event as { content?: string }).content, task) }
    }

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
      // stage_changed 可能带评论正文（comment create --stage ...），复用同一投影逻辑
      Object.assign(result, mergeResourceMentions(event.content, task))
      return result
    }

    case 'task_triggered':
      // task_triggered 不修改 Task 字段（last_triggered_at 由 triggerRecurringTask 直接更新）
      return base

    default:
      return base
  }
}
