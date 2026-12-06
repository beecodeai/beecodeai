import { z } from 'zod'
import { IdSchema } from './business-shared.js'
import { RpcError } from './rpc.js'

export type TaskRole = 'executor' | 'reviewer'

/** 一次 Task 成员/职责变更的请求项；多项组合在同一次事务内原子生效。 */
export const taskAgentChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assign_agent'), agentId: IdSchema }),
  z.object({ action: z.literal('pause_agent'), agentId: IdSchema }),
  z.object({ action: z.literal('resume_agent'), agentId: IdSchema }),
  z.object({ action: z.literal('remove_agent'), agentId: IdSchema }),
  z.object({
    action: z.literal('assign_role'),
    role: z.enum(['executor', 'reviewer']),
    toAgentId: IdSchema,
  }),
])

export type RequestedTaskAgentChange =
  | { action: 'assign_agent'; agentId: number }
  | { action: 'pause_agent'; agentId: number }
  | { action: 'resume_agent'; agentId: number }
  | { action: 'remove_agent'; agentId: number }
  | { action: 'assign_role'; role: TaskRole; toAgentId: number }

type RequestedMembershipChange = Exclude<
  RequestedTaskAgentChange,
  { action: 'assign_role'; role: TaskRole; toAgentId: number }
>

export type AppliedTaskAgentChange =
  | { action: 'assign_agent'; agentId: number }
  | { action: 'pause_agent'; agentId: number; fromStatus: 'active'; toStatus: 'paused' }
  | { action: 'resume_agent'; agentId: number; fromStatus: 'paused'; toStatus: 'active' }
  | { action: 'remove_agent'; agentId: number; fromStatus: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      fromAgentId: number | null
      toAgentId: number | null
    }

export interface TaskAgentSnapshot {
  agentIds: number[]
  pausedAgentIds: number[]
  executorAgentId: number | null
  reviewerAgentId: number | null
}

export interface PlannedAgentUpdate {
  changes: AppliedTaskAgentChange[]
  task: TaskAgentSnapshot
}

/** Replays canonical applied changes onto a Task projection snapshot. */
export function applyAgentChanges(
  task: TaskAgentSnapshot,
  changes: AppliedTaskAgentChange[],
): TaskAgentSnapshot {
  const agentIds = [...task.agentIds]
  const pausedAgentIds = [...task.pausedAgentIds]
  let executorAgentId = task.executorAgentId
  let reviewerAgentId = task.reviewerAgentId

  const remove = (ids: number[], agentId: number) => {
    const index = ids.indexOf(agentId)
    if (index !== -1) ids.splice(index, 1)
  }

  for (const change of changes) {
    switch (change.action) {
      case 'assign_agent':
        remove(pausedAgentIds, change.agentId)
        if (!agentIds.includes(change.agentId)) agentIds.push(change.agentId)
        break
      case 'pause_agent':
        remove(agentIds, change.agentId)
        if (!pausedAgentIds.includes(change.agentId)) pausedAgentIds.push(change.agentId)
        break
      case 'resume_agent':
        remove(pausedAgentIds, change.agentId)
        if (!agentIds.includes(change.agentId)) agentIds.push(change.agentId)
        break
      case 'remove_agent':
        remove(agentIds, change.agentId)
        remove(pausedAgentIds, change.agentId)
        break
      case 'assign_role':
        if (change.role === 'executor') executorAgentId = change.toAgentId
        else reviewerAgentId = change.toAgentId
        break
    }
  }

  return { agentIds, pausedAgentIds, executorAgentId, reviewerAgentId }
}

function invalid(message: string): never {
  throw new RpcError('InvalidParams', message)
}

function inUse(message: string): never {
  throw new RpcError('ObjectInUse', message)
}

/** 移除执行者/审查者时要么在同一请求交接，要么一次清空全部成员。 */
const HANDOVER_REQUIRED =
  '移除执行者或审查者时，需在同一请求中指定接任者；不保留成员时一次移除全部成员'

/**
 * Computes the canonical applied event and final Task membership/role snapshot.
 * This is intentionally pure so every entrypoint shares the exact same invariants.
 */
export function planAgentChanges(
  task: TaskAgentSnapshot,
  requested: RequestedTaskAgentChange[],
): PlannedAgentUpdate {
  if (requested.length === 0) {
    invalid('changes 不能为空')
  }

  const active = [...task.agentIds]
  const paused = [...task.pausedAgentIds]
  const originalMembers = new Set([...active, ...paused])
  if (active.some((id) => paused.includes(id))) {
    invalid('active 与 paused 成员不能重叠')
  }

  const membershipChanges = new Map<number, RequestedMembershipChange>()
  const roleChanges = new Map<
    TaskRole,
    Extract<RequestedTaskAgentChange, { action: 'assign_role' }>
  >()
  for (const change of requested) {
    if (change.action === 'assign_role') {
      if (roleChanges.has(change.role)) {
        invalid(`role "${change.role}" 重复分配`)
      }
      roleChanges.set(change.role, change)
      continue
    }
    if (membershipChanges.has(change.agentId)) {
      invalid(`agent "${change.agentId}" 有多个成员动作`)
    }
    membershipChanges.set(change.agentId, change)
  }

  const effectiveMembership: RequestedMembershipChange[] = []
  for (const change of membershipChanges.values()) {
    const isActive = active.includes(change.agentId)
    const isPaused = paused.includes(change.agentId)
    switch (change.action) {
      case 'assign_agent':
        if (isActive) continue
        effectiveMembership.push(
          isPaused ? { action: 'resume_agent', agentId: change.agentId } : change,
        )
        break
      case 'pause_agent':
        if (isPaused) continue
        if (!isActive) invalid(`agent "${change.agentId}" 不是当前成员`)
        effectiveMembership.push(change)
        break
      case 'resume_agent':
        if (isActive) continue
        if (!isPaused) invalid(`agent "${change.agentId}" 不是当前成员`)
        effectiveMembership.push(change)
        break
      case 'remove_agent':
        if (!isActive && !isPaused) continue
        effectiveMembership.push(change)
        break
    }
  }

  for (const change of effectiveMembership) {
    const id = change.agentId
    const activeIndex = active.indexOf(id)
    const pausedIndex = paused.indexOf(id)
    switch (change.action) {
      case 'assign_agent':
        active.push(id)
        break
      case 'pause_agent':
        active.splice(activeIndex, 1)
        paused.push(id)
        break
      case 'resume_agent':
        paused.splice(pausedIndex, 1)
        active.push(id)
        break
      case 'remove_agent':
        if (activeIndex !== -1) active.splice(activeIndex, 1)
        if (pausedIndex !== -1) paused.splice(pausedIndex, 1)
        break
    }
  }

  const finalMembers = new Set([...active, ...paused])
  const originalExecutor = task.executorAgentId
  const originalReviewer = task.reviewerAgentId
  let executor: number | null = originalExecutor
  let reviewer: number | null = originalReviewer
  const initialMemberCount = originalMembers.size
  const assignedFromEmpty = effectiveMembership.filter(
    (change): change is Extract<RequestedMembershipChange, { action: 'assign_agent' }> =>
      change.action === 'assign_agent',
  )

  const firstAssigned = assignedFromEmpty[0]
  if (initialMemberCount === 0 && firstAssigned) {
    const explicitlyAssignedAgents = new Set(
      [...roleChanges.values()].map((change) => change.toAgentId),
    )
    const automaticCandidates = assignedFromEmpty.filter(
      (change) => !explicitlyAssignedAgents.has(change.agentId),
    )
    executor =
      roleChanges.get('executor')?.toAgentId ??
      automaticCandidates.shift()?.agentId ??
      firstAssigned.agentId
    reviewer =
      roleChanges.get('reviewer')?.toAgentId ??
      automaticCandidates.shift()?.agentId ??
      firstAssigned.agentId
  } else if (
    initialMemberCount === 1 &&
    finalMembers.size >= 2 &&
    firstAssigned &&
    roleChanges.size === 0
  ) {
    reviewer = firstAssigned.agentId
  }

  for (const [role, change] of roleChanges) {
    if (!finalMembers.has(change.toAgentId)) {
      invalid(`role "${role}" 的目标不是最终成员`)
    }
    if (role === 'executor') executor = change.toAgentId
    else reviewer = change.toAgentId
  }

  if (finalMembers.size === 0) {
    executor = null
    reviewer = null
  } else if (!executor || !reviewer || !finalMembers.has(executor) || !finalMembers.has(reviewer)) {
    inUse(HANDOVER_REQUIRED)
  }

  const removedRoleHolder = effectiveMembership.some(
    (change) =>
      change.action === 'remove_agent' &&
      (change.agentId === originalExecutor || change.agentId === originalReviewer),
  )
  if (removedRoleHolder && finalMembers.size > 0) {
    if (
      (originalExecutor && !finalMembers.has(originalExecutor) && !roleChanges.has('executor')) ||
      (originalReviewer && !finalMembers.has(originalReviewer) && !roleChanges.has('reviewer'))
    ) {
      inUse(HANDOVER_REQUIRED)
    }
  }

  const roleTargets: Record<TaskRole, number | null> = { executor, reviewer }
  const roleChangesApplied: AppliedTaskAgentChange[] = (['executor', 'reviewer'] as const)
    .filter(
      (role) => (role === 'executor' ? originalExecutor : originalReviewer) !== roleTargets[role],
    )
    .map((role) => ({
      action: 'assign_role',
      role,
      fromAgentId: role === 'executor' ? originalExecutor : originalReviewer,
      toAgentId: roleTargets[role],
    }))

  const appliedMembership: AppliedTaskAgentChange[] = []
  for (const change of effectiveMembership) {
    const wasActive = task.agentIds.includes(change.agentId)
    const wasPaused = task.pausedAgentIds.includes(change.agentId)
    switch (change.action) {
      case 'assign_agent':
        appliedMembership.push(change)
        break
      case 'pause_agent':
        appliedMembership.push({ ...change, fromStatus: 'active', toStatus: 'paused' })
        break
      case 'resume_agent':
        appliedMembership.push({ ...change, fromStatus: 'paused', toStatus: 'active' })
        break
      case 'remove_agent':
        appliedMembership.push({
          ...change,
          fromStatus: wasActive ? 'active' : wasPaused ? 'paused' : 'active',
        })
        break
    }
  }

  const startsOrResumes = appliedMembership.filter(
    (change) => change.action === 'assign_agent' || change.action === 'resume_agent',
  )
  const pauses = appliedMembership.filter((change) => change.action === 'pause_agent')
  const removals = appliedMembership.filter((change) => change.action === 'remove_agent')

  return {
    changes: [...startsOrResumes, ...roleChangesApplied, ...pauses, ...removals],
    task: {
      agentIds: active,
      pausedAgentIds: paused,
      executorAgentId: executor,
      reviewerAgentId: reviewer,
    },
  }
}
