export type TaskRole = 'executor' | 'reviewer'

export type RequestedTaskAgentChange =
  | { action: 'assign_agent'; agent_id: string }
  | { action: 'pause_agent'; agent_id: string }
  | { action: 'resume_agent'; agent_id: string }
  | { action: 'remove_agent'; agent_id: string }
  | { action: 'assign_role'; role: TaskRole; to_agent_id: string }

type RequestedMembershipChange = Exclude<
  RequestedTaskAgentChange,
  { action: 'assign_role'; role: TaskRole; to_agent_id: string }
>

export type AppliedTaskAgentChange =
  | { action: 'assign_agent'; agent_id: string }
  | { action: 'pause_agent'; agent_id: string; from_status: 'active'; to_status: 'paused' }
  | { action: 'resume_agent'; agent_id: string; from_status: 'paused'; to_status: 'active' }
  | { action: 'remove_agent'; agent_id: string; from_status: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      from_agent_id: string | null
      to_agent_id: string | null
    }

export interface TaskAgentSnapshot {
  agent_ids: string[]
  paused_agent_ids: string[]
  executor_agent_id: string | null
  reviewer_agent_id: string | null
}

export interface PlannedAgentUpdate {
  changes: AppliedTaskAgentChange[]
  task: TaskAgentSnapshot
}

function domainError(code: string, message: string): never {
  throw new Error(`${code}: ${message}`)
}

/**
 * Computes the canonical applied event and final Task membership/role snapshot.
 * This is intentionally pure so every entrypoint shares the exact same invariants.
 */
export function planAgentChanges(
  task: TaskAgentSnapshot,
  requested: RequestedTaskAgentChange[],
): PlannedAgentUpdate {
  if (requested.length === 0) {
    domainError('InvalidAgentChange', 'changes 不能为空')
  }

  const active = [...task.agent_ids]
  const paused = [...task.paused_agent_ids]
  const originalActive = [...active]
  const originalPaused = [...paused]
  const originalMembers = new Set([...active, ...paused])
  if (active.some((id) => paused.includes(id))) {
    domainError('InvalidRoleAssignment', 'active 与 paused 成员不能重叠')
  }

  const membershipChanges = new Map<string, RequestedMembershipChange>()
  const roleChanges = new Map<
    TaskRole,
    Extract<RequestedTaskAgentChange, { action: 'assign_role' }>
  >()
  for (const change of requested) {
    if (change.action === 'assign_role') {
      if (roleChanges.has(change.role)) {
        domainError('ConflictingAgentChange', `role "${change.role}" 重复分配`)
      }
      roleChanges.set(change.role, change)
      continue
    }
    if (membershipChanges.has(change.agent_id)) {
      domainError('ConflictingAgentChange', `agent "${change.agent_id}" 有多个成员动作`)
    }
    membershipChanges.set(change.agent_id, change)
  }

  const effectiveMembership: RequestedMembershipChange[] = []
  for (const change of membershipChanges.values()) {
    const isActive = active.includes(change.agent_id)
    const isPaused = paused.includes(change.agent_id)
    switch (change.action) {
      case 'assign_agent':
        if (isActive) continue
        if (isPaused)
          domainError('AgentPaused', `agent "${change.agent_id}" 已暂停，应使用 resume_agent`)
        effectiveMembership.push(change)
        break
      case 'pause_agent':
        if (isPaused) continue
        if (!isActive) domainError('AgentNotMember', `agent "${change.agent_id}" 不是当前成员`)
        effectiveMembership.push(change)
        break
      case 'resume_agent':
        if (isActive) continue
        if (!isPaused) domainError('AgentNotMember', `agent "${change.agent_id}" 不是当前成员`)
        effectiveMembership.push(change)
        break
      case 'remove_agent':
        if (!isActive && !isPaused) continue
        effectiveMembership.push(change)
        break
    }
  }

  for (const change of effectiveMembership) {
    const id = change.agent_id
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
  // Pre-role snapshots can exist only from databases created before the migration.
  // Their historical member order is used once to materialize a durable role event.
  const legacyFirst: string | null = originalActive[0] ?? originalPaused[0] ?? null
  const legacySecond: string | null = originalActive[1] ?? originalPaused[0] ?? legacyFirst
  const originalExecutor = task.executor_agent_id ?? legacyFirst
  const originalReviewer = task.reviewer_agent_id ?? legacySecond
  let executor: string | null = originalExecutor
  let reviewer: string | null = originalReviewer
  const initialMemberCount = originalMembers.size
  const assignedFromEmpty = effectiveMembership.filter(
    (change): change is Extract<RequestedMembershipChange, { action: 'assign_agent' }> =>
      change.action === 'assign_agent',
  )

  if (initialMemberCount === 0 && assignedFromEmpty.length > 0) {
    executor = assignedFromEmpty[0].agent_id
    reviewer = assignedFromEmpty[Math.min(1, assignedFromEmpty.length - 1)].agent_id
  } else if (initialMemberCount === 1 && finalMembers.size >= 2 && assignedFromEmpty.length > 0) {
    reviewer = assignedFromEmpty[0].agent_id
  }

  for (const [role, change] of roleChanges) {
    if (!finalMembers.has(change.to_agent_id)) {
      domainError('RoleTargetNotMember', `role "${role}" 的目标不是最终成员`)
    }
    if (role === 'executor') executor = change.to_agent_id
    else reviewer = change.to_agent_id
  }

  if (finalMembers.size === 0) {
    executor = null
    reviewer = null
  } else if (!executor || !reviewer || !finalMembers.has(executor) || !finalMembers.has(reviewer)) {
    domainError('RoleHandoffRequired', '移除职责成员前必须在同一请求中完成交接')
  }

  const removedRoleHolder = effectiveMembership.some(
    (change) =>
      change.action === 'remove_agent' &&
      (change.agent_id === originalExecutor || change.agent_id === originalReviewer),
  )
  if (removedRoleHolder && finalMembers.size > 0) {
    if (
      (originalExecutor && !finalMembers.has(originalExecutor) && !roleChanges.has('executor')) ||
      (originalReviewer && !finalMembers.has(originalReviewer) && !roleChanges.has('reviewer'))
    ) {
      domainError('RoleHandoffRequired', '移除职责成员前必须在同一请求中完成交接')
    }
  }

  const roleTargets: Record<TaskRole, string | null> = { executor, reviewer }
  const roleChangesApplied: AppliedTaskAgentChange[] = (['executor', 'reviewer'] as const)
    .filter(
      (role) => (role === 'executor' ? originalExecutor : originalReviewer) !== roleTargets[role],
    )
    .map((role) => ({
      action: 'assign_role',
      role,
      from_agent_id: role === 'executor' ? originalExecutor : originalReviewer,
      to_agent_id: roleTargets[role],
    }))

  const appliedMembership: AppliedTaskAgentChange[] = []
  for (const change of effectiveMembership) {
    const wasActive = task.agent_ids.includes(change.agent_id)
    const wasPaused = task.paused_agent_ids.includes(change.agent_id)
    switch (change.action) {
      case 'assign_agent':
        appliedMembership.push(change)
        break
      case 'pause_agent':
        appliedMembership.push({ ...change, from_status: 'active', to_status: 'paused' })
        break
      case 'resume_agent':
        appliedMembership.push({ ...change, from_status: 'paused', to_status: 'active' })
        break
      case 'remove_agent':
        appliedMembership.push({
          ...change,
          from_status: wasActive ? 'active' : wasPaused ? 'paused' : 'active',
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
      agent_ids: active,
      paused_agent_ids: paused,
      executor_agent_id: executor,
      reviewer_agent_id: reviewer,
    },
  }
}
