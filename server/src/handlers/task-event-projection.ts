/**
 * Task Event Projection — 根据事件类型计算 tasks 表更新字段
 *
 * 纯函数，不依赖数据库或外部模块，仅依赖 TaskEvent 类型。
 */
import type { TaskEvent } from '../schemas/task-events'
import type { AppliedTaskAgentChange, TaskRole } from '../services/task-agent-changes'
import { encodeWorkflowStage } from '../services/task-workflow'
import { extractMentionedCredentialIds, extractMentionedRepoIds } from '../utils/markdown-mentions'

/**
 * 从事件 content 中提取 credential 和 repo mention，去重合并到现有投影字段。
 *
 * 所有携带评论正文的事件（comment / stage_changed）共用此逻辑，
 * 避免不同事件写入路径漏掉资源投影。
 */
function mergeResourceMentions(
  content: string | undefined,
  task: { credentialIds?: string | null; referencedRepoIds?: string | null },
): Record<string, unknown> {
  if (!content) return {}

  const currentDsIds = JSON.parse(task.credentialIds ?? '[]') as string[]
  const currentRepoIds = JSON.parse(task.referencedRepoIds ?? '[]') as string[]
  const newDsIds = extractMentionedCredentialIds(content)
  const newRepoIds = extractMentionedRepoIds(content)

  const patch: Record<string, unknown> = {}
  if (newDsIds.length > 0) {
    patch.credentialIds = JSON.stringify([...new Set([...currentDsIds, ...newDsIds])])
  }
  if (newRepoIds.length > 0) {
    patch.referencedRepoIds = JSON.stringify([...new Set([...currentRepoIds, ...newRepoIds])])
  }
  return patch
}

/** 事件投影使用的 task 状态快照类型 */
export type TaskProjectionState = {
  id: string
  status?: string | null
  agentIds: string
  workflowStage?: string | null
  isRecurring?: number | boolean
  pausedAgentIds?: string | null
  relatedIds?: string | null
  credentialIds?: string | null
  referencedRepoIds?: string | null
  executorAgentId?: string | null
  reviewerAgentId?: string | null
  autoFollowUpEnabled?: number | null
  autoFollowUpLastActivityAt?: number | null
  privilegedMode?: boolean | null
}

function isAutoFollowUpObservable(task: {
  status?: string | null
  workflowStage?: string | null
  agentIds: string
  executorAgentId?: string | null
}): boolean {
  if (task.status !== 'open' || task.workflowStage === 'done' || !task.executorAgentId) return false
  return (JSON.parse(task.agentIds) as string[]).includes(task.executorAgentId)
}

function autoFollowUpPatchForEvent(
  event: TaskEvent,
  task: TaskProjectionState,
  projected: Record<string, unknown>,
): Record<string, unknown> {
  if (task.autoFollowUpEnabled !== 1) return {}

  const after = {
    status: (projected.status as string | undefined) ?? task.status,
    workflowStage: Object.hasOwn(projected, 'workflowStage')
      ? (projected.workflowStage as string | null)
      : task.workflowStage,
    agentIds: (projected.agentIds as string | undefined) ?? task.agentIds,
    executorAgentId:
      (projected.executorAgentId as string | null | undefined) ?? task.executorAgentId,
  }
  const observableAfter = isAutoFollowUpObservable(after)

  if (!observableAfter) return { autoFollowUpLastActivityAt: null }

  const observableBefore = isAutoFollowUpObservable(task)
  if (!observableBefore) {
    return { autoFollowUpLastActivityAt: event.created_at }
  }
  if (
    (event.type === 'comment' ||
      event.type === 'workflow_action' ||
      (event.type === 'stage_changed' && Boolean(event.content?.trim()))) &&
    event.author_type === 'agent' &&
    event.content?.trim()
  ) {
    return { autoFollowUpLastActivityAt: event.created_at }
  }
  if (event.type === 'agents_updated') {
    if (after.executorAgentId !== task.executorAgentId) {
      return { autoFollowUpLastActivityAt: event.created_at }
    }
  }
  return {}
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

  let projected: Record<string, unknown>
  switch (event.type) {
    case 'task_created':
      projected = {
        ...base,
        title: event.title,
        repoId: event.repo_id,
        status: 'open',
      }
      break

    case 'agents_updated': {
      if ('changes' in event) {
        projected = applyAgentChanges(event.changes, task, base)
        break
      }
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

      projected = {
        ...base,
        agentIds: JSON.stringify(agentIds),
        pausedAgentIds: JSON.stringify(pausedIds),
      }
      break
    }

    case 'task_closed':
      projected = {
        ...base,
        status: 'closed',
        closedAt: event.created_at,
        privilegedMode: false,
      }
      break

    case 'task_reopened':
      projected = {
        ...base,
        status: 'open',
        closedAt: null,
        privilegedMode: false,
      }
      break

    case 'comment': {
      // 从评论 content 中提取 credential 和 repo mention，去重合并投影到 tasks 表
      projected = {
        ...base,
        ...mergeResourceMentions((event as { content?: string }).content, task),
      }
      break
    }

    case 'tasks_linked': {
      const relatedIds = JSON.parse(task.relatedIds ?? '[]') as string[]
      if (!relatedIds.includes(event.related_task_id)) {
        relatedIds.push(event.related_task_id)
      }
      projected = {
        ...base,
        relatedIds: JSON.stringify(relatedIds),
      }
      break
    }

    case 'stage_changed': {
      const result: Record<string, unknown> = { ...base }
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
      // 历史 stage_changed 可能带评论正文，按普通评论复用同一投影逻辑
      Object.assign(result, mergeResourceMentions(event.content, task))
      projected = result
      break
    }

    case 'workflow_action':
      projected = {
        ...base,
        workflowStage: encodeWorkflowStage(
          event.new_stage,
          task.isRecurring === 1 || task.isRecurring === true,
        ),
        ...mergeResourceMentions(event.content, task),
        ...(event.workflow_action === 'enter-privileged'
          ? { privilegedMode: true }
          : event.workflow_action === 'exit-privileged' || event.new_stage === 'done'
            ? { privilegedMode: false }
            : {}),
      }
      break

    case 'task_triggered':
      // task_triggered 不修改 Task 字段（last_triggered_at 由 triggerRecurringTask 直接更新）
      projected = base
      break

    default:
      projected = base
      break
  }
  return { ...projected, ...autoFollowUpPatchForEvent(event, task, projected) }
}

function applyAgentChanges(
  changes: AppliedTaskAgentChange[],
  task: TaskProjectionState,
  base: Record<string, unknown>,
): Record<string, unknown> {
  const active = JSON.parse(task.agentIds) as string[]
  const paused = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
  const legacyFirst = active.at(0) ?? paused.at(0) ?? null
  const legacySecond = active.at(1) ?? paused.at(0) ?? legacyFirst
  let executor = task.executorAgentId ?? legacyFirst
  let reviewer = task.reviewerAgentId ?? legacySecond

  const members = () => new Set([...active, ...paused])
  const roleValue = (role: TaskRole) => (role === 'executor' ? executor : reviewer)
  const setRoleValue = (role: TaskRole, agentId: string | null) => {
    if (role === 'executor') executor = agentId
    else reviewer = agentId
  }

  for (const change of changes) {
    const activeIndex = active.indexOf('agent_id' in change ? change.agent_id : '')
    const pausedIndex = paused.indexOf('agent_id' in change ? change.agent_id : '')
    switch (change.action) {
      case 'assign_agent':
        if (activeIndex !== -1 || pausedIndex !== -1) {
          throw new Error(`agents_updated assign_agent requires non-member: ${change.agent_id}`)
        }
        active.push(change.agent_id)
        break
      case 'pause_agent':
        if (
          change.from_status !== 'active' ||
          change.to_status !== 'paused' ||
          activeIndex === -1
        ) {
          throw new Error(`agents_updated pause_agent from_status mismatch: ${change.agent_id}`)
        }
        active.splice(activeIndex, 1)
        paused.push(change.agent_id)
        break
      case 'resume_agent':
        if (
          change.from_status !== 'paused' ||
          change.to_status !== 'active' ||
          pausedIndex === -1
        ) {
          throw new Error(`agents_updated resume_agent from_status mismatch: ${change.agent_id}`)
        }
        paused.splice(pausedIndex, 1)
        active.push(change.agent_id)
        break
      case 'assign_role':
        if (roleValue(change.role) !== change.from_agent_id) {
          throw new Error(`agents_updated assign_role from_agent_id mismatch: ${change.role}`)
        }
        if (change.to_agent_id !== null && !members().has(change.to_agent_id)) {
          throw new Error(`agents_updated assign_role target is not a member: ${change.role}`)
        }
        setRoleValue(change.role, change.to_agent_id)
        break
      case 'remove_agent':
        if (
          (change.from_status === 'active' && activeIndex === -1) ||
          (change.from_status === 'paused' && pausedIndex === -1)
        ) {
          throw new Error(`agents_updated remove_agent from_status mismatch: ${change.agent_id}`)
        }
        if (activeIndex !== -1) active.splice(activeIndex, 1)
        if (pausedIndex !== -1) paused.splice(pausedIndex, 1)
        break
    }
  }

  const finalMembers = members()
  if (
    (finalMembers.size === 0 && (executor !== null || reviewer !== null)) ||
    (finalMembers.size > 0 &&
      (!executor || !reviewer || !finalMembers.has(executor) || !finalMembers.has(reviewer)))
  ) {
    throw new Error('agents_updated violates role membership invariants')
  }

  return {
    ...base,
    agentIds: JSON.stringify(active),
    pausedAgentIds: JSON.stringify(paused),
    executorAgentId: executor,
    reviewerAgentId: reviewer,
  }
}
